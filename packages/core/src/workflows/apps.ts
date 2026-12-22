import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { fillFields } from '../channels/templates.js';
import { SamError } from '../errors.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import type { ActionContext, ActionRegistry } from './actions.js';
import {
  accountKey,
  chooseAccount,
  loginProblem,
  loginRule,
  MAIN_ACCOUNT,
  type LoginRule,
} from './loginRule.js';
import { stepValues } from './values.js';

/**
 * Other apps that automations can send to (like the app nodes in n8n and Gumloop): Slack,
 * Microsoft Teams, Discord, Google Sheets, Notion and Airtable. Each is connected once in
 * Settings > Connections with its own link or key, which stays in this workspace and is
 * never shown again. Every app is reached only at its own fixed web address, so a step
 * can't be pointed at anything else.
 */
export const APP_NAMES = ['slack', 'teams', 'discord', 'sheets', 'notion', 'airtable'] as const;
export type AppName = (typeof APP_NAMES)[number];

export interface AppField {
  key: string;
  label: string;
  /** Kept secret: shown only as "saved" once entered. */
  secret: boolean;
  placeholder?: string;
}

interface AppInfo {
  label: string;
  help: string;
  fields: AppField[];
  schema: z.ZodType<Record<string, string>>;
}

const https = (hosts: RegExp, what: string) =>
  z
    .string()
    .trim()
    .max(2000)
    .refine((v) => {
      try {
        const u = new URL(v);
        return u.protocol === 'https:' && hosts.test(u.hostname) && u.username === '';
      } catch {
        return false;
      }
    }, `paste the ${what}`);

const SHEETS_SCRIPT = `function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  sheet.appendRow(data.values);
  return ContentService.createTextOutput('ok');
}`;

export const APPS: Record<AppName, AppInfo> = {
  slack: {
    label: 'Slack',
    help: 'In Slack, add the "Incoming WebHooks" app (or make an app with incoming webhooks), pick a channel and paste its webhook link here.',
    fields: [
      {
        key: 'webhookUrl',
        label: 'Slack webhook link',
        secret: true,
        placeholder: 'https://hooks.slack.com/services/…',
      },
    ],
    schema: z
      .object({
        webhookUrl: https(/^hooks\.slack\.com$/, 'link that starts with https://hooks.slack.com'),
      })
      .strict(),
  },
  teams: {
    label: 'Microsoft Teams',
    help: 'In the Teams channel, choose Workflows > "Post to a channel when a webhook request is received", then paste the link it gives you.',
    fields: [{ key: 'webhookUrl', label: 'Teams webhook link', secret: true }],
    schema: z
      .object({
        webhookUrl: https(
          /(^|\.)(webhook\.office\.com|logic\.azure\.com|powerplatform\.com)$/,
          'Teams workflow or webhook link',
        ),
      })
      .strict(),
  },
  discord: {
    label: 'Discord',
    help: 'In Discord, open the channel settings > Integrations > Webhooks > New webhook, then copy its link.',
    fields: [
      {
        key: 'webhookUrl',
        label: 'Discord webhook link',
        secret: true,
        placeholder: 'https://discord.com/api/webhooks/…',
      },
    ],
    schema: z
      .object({
        webhookUrl: https(/^(discord|discordapp)\.com$/, 'Discord webhook link').refine(
          (v) => v.includes('/api/webhooks/'),
          'paste the Discord webhook link',
        ),
      })
      .strict(),
  },
  sheets: {
    label: 'Google Sheets',
    help: `In your sheet choose Extensions > Apps Script, paste the script below, then Deploy > New deployment > Web app (run as you, anyone can use it) and paste the web app link here. Each step adds a row to the first tab.\n\n${SHEETS_SCRIPT}`,
    fields: [
      {
        key: 'webAppUrl',
        label: 'Apps Script web app link',
        secret: true,
        placeholder: 'https://script.google.com/macros/s/…/exec',
      },
    ],
    schema: z
      .object({
        webAppUrl: https(/^script\.google\.com$/, 'web app link from script.google.com'),
      })
      .strict(),
  },
  notion: {
    label: 'Notion',
    help: 'Make an internal integration at notion.so/profile/integrations, copy its secret, and share your database with it (••• > Connections). The database id is the long code in its link.',
    fields: [
      { key: 'token', label: 'Notion integration secret', secret: true },
      { key: 'databaseId', label: 'Database id', secret: false },
      { key: 'titleProperty', label: 'Title column (usually Name)', secret: false },
    ],
    schema: z
      .object({
        token: z
          .string()
          .trim()
          .regex(/^(secret_|ntn_)[A-Za-z0-9]{20,}$/, 'paste the secret that starts with ntn_'),
        databaseId: z
          .string()
          .trim()
          .transform((v) => v.replaceAll('-', ''))
          .pipe(z.string().regex(/^[0-9a-f]{32}$/i, 'paste the 32-character database id')),
        titleProperty: z.string().trim().min(1).max(100).default('Name'),
      })
      .strict(),
  },
  airtable: {
    label: 'Airtable',
    help: 'Make a personal access token at airtable.com/create/tokens with data.records:write on your base. The base id starts with "app" and is in the base\'s link.',
    fields: [
      { key: 'token', label: 'Airtable access token', secret: true },
      { key: 'baseId', label: 'Base id', secret: false, placeholder: 'app…' },
      { key: 'table', label: 'Table name', secret: false },
    ],
    schema: z
      .object({
        token: z
          .string()
          .trim()
          .regex(/^pat[A-Za-z0-9.]{20,}$/, 'paste the token that starts with pat'),
        baseId: z
          .string()
          .trim()
          .regex(/^app[A-Za-z0-9]{10,20}$/, 'paste the base id that starts with app'),
        table: z.string().trim().min(1).max(100),
      })
      .strict(),
  },
};

const appName = z.enum(APP_NAMES);
const key = (app: AppName) => `app:${app}`;

function readApp(ctx: Ctx, app: AppName, account = MAIN_ACCOUNT): Record<string, string> | null {
  const saved = readSecret(ctx, accountKey(app, account));
  return saved === null ? null : (JSON.parse(saved) as Record<string, string>);
}

/** Connects an app, replacing an earlier connection. */
export function saveAppConnection(ctx: Ctx, app: string, input: unknown): void {
  const name = parseInput(appName, app, 'app');
  const settings = parseInput(APPS[name].schema, input, `${APPS[name].label} settings`);
  saveSecret(ctx, key(name), JSON.stringify(settings));
}

export function removeAppConnection(ctx: Ctx, app: string): void {
  const name = parseInput(appName, app, 'app');
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(key(name));
}

export interface AppStatus {
  app: AppName;
  label: string;
  help: string;
  connected: boolean;
  fields: AppField[];
  /** The values that aren't secret, to show what it is connected to. */
  shown: Record<string, string>;
}

/** Every app, whether it is connected, and how to connect it. Secrets are never included. */
export function appConnections(ctx: Ctx): AppStatus[] {
  return APP_NAMES.map((app) => {
    const saved = readApp(ctx, app);
    const info = APPS[app];
    return {
      app,
      label: info.label,
      help: info.help,
      connected: saved !== null,
      fields: info.fields,
      shown: Object.fromEntries(
        info.fields.filter((f) => !f.secret).map((f) => [f.key, saved?.[f.key] ?? '']),
      ),
    };
  });
}

function connection(ctx: Ctx, app: AppName, account = MAIN_ACCOUNT): Record<string, string> {
  const saved = readApp(ctx, app, account);
  if (saved === null && account !== MAIN_ACCOUNT) {
    throw new Error(
      `The ${APPS[app].label} account chosen for this person can't be used now. Connect it again in Settings > Connections`,
    );
  }
  if (saved === null) {
    // An ordinary error, so the step is tried again (someone may be connecting it now).
    throw new Error(`Connect ${APPS[app].label} in Settings > Connections first`);
  }
  return saved;
}

/** "Name: value" lines into fields. Lines without a colon are skipped. */
export function linesToFields(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    if (name !== '') out[name] = line.slice(at + 1).trim();
  }
  return out;
}

export interface AppDeps {
  fetch?: typeof fetch;
}

async function send(
  doFetch: typeof fetch,
  app: AppName,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await doFetch(url, {
    method: 'POST',
    redirect: app === 'sheets' ? 'follow' : 'manual',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'SAM-Workflow/1', ...headers },
    body: JSON.stringify(body),
  });
  const text = (await res.text()).slice(0, 2000);
  if (res.status >= 300) {
    // Thrown so the step is retried before it counts as failed.
    throw new Error(`${APPS[app].label} answered ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  return text;
}

function json(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const message = z.string().trim().min(1).max(4000);
const lines = z.array(z.string().max(2000)).min(1).max(50);

/** Posts a short message to a chat app, e.g. to test the connection. */
export async function sendAppMessage(
  ctx: Ctx,
  app: AppName,
  text: string,
  deps: AppDeps = {},
  account = MAIN_ACCOUNT,
): Promise<void> {
  const doFetch = deps.fetch ?? fetch;
  const c = connection(ctx, app, account);
  const url = c.webhookUrl ?? '';
  if (app === 'slack') await send(doFetch, app, url, { text });
  else if (app === 'discord') await send(doFetch, app, url, { content: text.slice(0, 2000) });
  else if (app === 'teams') {
    // Teams workflows take an Adaptive Card; older connectors take plain text too.
    await send(doFetch, app, url, {
      text,
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          content: {
            type: 'AdaptiveCard',
            version: '1.4',
            body: [{ type: 'TextBlock', text, wrap: true }],
          },
        },
      ],
    });
  } else {
    throw new SamError('VALIDATION', `${APPS[app].label} doesn't take messages`);
  }
}

/** The account for this contact, by the step's own rule. */
const chosen = (ac: ActionContext, app: AppName, login: LoginRule): string =>
  chooseAccount(ac.ctx, app, login, (t) => fillFields(t, stepValues(ac)));
const checkLogin =
  (app: AppName) =>
  (ctx: Ctx, p: { login?: LoginRule }): string | null =>
    loginProblem(ctx, app, p.login);

export function registerAppActions(registry: ActionRegistry, deps: AppDeps = {}): ActionRegistry {
  const doFetch = deps.fetch ?? fetch;
  const chat = (app: 'slack' | 'teams' | 'discord') =>
    registry.register({
      name: `${app}_message`,
      label: `${APPS[app].label}: post a message`,
      description: `Post a message to your ${APPS[app].label} channel. Use {{tags}} for the contact and what earlier steps made.`,
      params: z.object({ message, login: loginRule }).strict(),
      check: checkLogin(app),
      run: async (ac, p) => {
        await sendAppMessage(
          ac.ctx,
          app,
          fillFields(p.message, stepValues(ac)),
          deps,
          chosen(ac, app, p.login),
        );
        return { posted: true };
      },
    });
  chat('slack');
  chat('teams');
  chat('discord');
  return registry
    .register({
      name: 'sheets_add_row',
      label: 'Google Sheets: add a row',
      description:
        'Add a row to your Google Sheet: one value per line, left to right, e.g. {{fullName}} then {{email}}.',
      params: z.object({ values: lines, login: loginRule }).strict(),
      check: checkLogin('sheets'),
      run: async (ac, p) => {
        const values = stepValues(ac);
        const c = connection(ac.ctx, 'sheets', chosen(ac, 'sheets', p.login));
        const row = p.values.map((v) => fillFields(v, values));
        await send(doFetch, 'sheets', c.webAppUrl ?? '', { values: row });
        return { row: row.join(' | ').slice(0, 500) };
      },
    })
    .register({
      name: 'notion_add_page',
      label: 'Notion: add a page',
      description:
        'Add a page to your Notion database, with a title and some text inside, e.g. a note about the enquiry.',
      params: z
        .object({
          title: z.string().trim().min(1).max(200),
          text: z.string().trim().max(2000).optional(),
          login: loginRule,
        })
        .strict(),
      check: checkLogin('notion'),
      run: async (ac, p) => {
        const values = stepValues(ac);
        const c = connection(ac.ctx, 'notion', chosen(ac, 'notion', p.login));
        const title = fillFields(p.title, values).slice(0, 200) || p.title;
        const text = p.text === undefined ? '' : fillFields(p.text, values).slice(0, 2000);
        const answer = await send(
          doFetch,
          'notion',
          'https://api.notion.com/v1/pages',
          {
            parent: { database_id: c.databaseId },
            properties: {
              [c.titleProperty ?? 'Name']: { title: [{ text: { content: title } }] },
            },
            ...(text === ''
              ? {}
              : {
                  children: [
                    {
                      object: 'block',
                      type: 'paragraph',
                      paragraph: { rich_text: [{ type: 'text', text: { content: text } }] },
                    },
                  ],
                }),
          },
          { Authorization: `Bearer ${c.token ?? ''}`, 'Notion-Version': '2022-06-28' },
        );
        const url = json(answer).url;
        return { title, ...(typeof url === 'string' ? { url } : {}) };
      },
    })
    .register({
      name: 'airtable_add_record',
      label: 'Airtable: add a record',
      description:
        'Add a record to your Airtable table: one "Column: value" per line, e.g. "Name: {{fullName}}".',
      params: z.object({ fields: lines, login: loginRule }).strict(),
      check: checkLogin('airtable'),
      run: async (ac, p) => {
        const values = stepValues(ac);
        const c = connection(ac.ctx, 'airtable', chosen(ac, 'airtable', p.login));
        const fields = linesToFields(p.fields.map((l) => fillFields(l, values)));
        if (Object.keys(fields).length === 0) {
          throw new SamError('VALIDATION', 'Write each field as "Column: value"');
        }
        const answer = await send(
          doFetch,
          'airtable',
          `https://api.airtable.com/v0/${c.baseId ?? ''}/${encodeURIComponent(c.table ?? '')}`,
          { records: [{ fields }], typecast: true },
          { Authorization: `Bearer ${c.token ?? ''}` },
        );
        const records = json(answer).records;
        const id = Array.isArray(records)
          ? (records[0] as { id?: unknown } | undefined)?.id
          : undefined;
        return { ...(typeof id === 'string' ? { recordId: id } : {}), fields };
      },
    })
    .addNeed(['slack_message'], appNeed('slack'))
    .addNeed(['teams_message'], appNeed('teams'))
    .addNeed(['discord_message'], appNeed('discord'))
    .addNeed(['sheets_add_row'], appNeed('sheets'))
    .addNeed(['notion_add_page'], appNeed('notion'))
    .addNeed(['airtable_add_record'], appNeed('airtable'));
}

function appNeed(app: AppName): (ctx: Ctx) => string | null {
  return (ctx) =>
    readApp(ctx, app) === null &&
    ctx.db.prepare('SELECT 1 FROM app_accounts WHERE app = ?').get(app) === undefined
      ? `Connect ${APPS[app].label} in Settings > Connections`
      : null;
}

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { listMailboxes } from '../channels/mailboxes.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import { checkIdToken, PERSONAL_TENANT, type Person, type Provider } from './idToken.js';
import { askOutside, outsideProblem, text, type OutsideDeps } from './outsideCall.js';

/**
 * Signing in to the business's own Google and Microsoft accounts, through an app the business
 * made there itself. SAM has no app of its own and never uses anybody else's. The sign-in
 * happens in the normal browser, on Google's or Microsoft's page, and comes back to SAM on
 * this computer. What SAM may do is asked for per feature, never more than is switched on.
 */
export const PROVIDER_NAMES: Record<Provider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
};

export const OWN_USES = ['mail', 'calendar', 'files', 'team'] as const;
export type OwnUse = (typeof OWN_USES)[number];

/** Where the calendar SAM writes to is kept (see calendarSync.ts). */
export const CALENDAR_KEY = 'calendar_account';

/** Where the browser comes back to. */
export const OWN_SIGN_IN_PATH = '/own-sign-in';

const GRAPH = 'https://graph.microsoft.com/';
const SCOPES: Record<Provider, Record<OwnUse, readonly string[]>> = {
  google: {
    mail: ['https://mail.google.com/'],
    calendar: [
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    ],
    files: ['https://www.googleapis.com/auth/drive.readonly'],
    team: ['https://www.googleapis.com/auth/admin.directory.group.readonly'],
  },
  microsoft: {
    mail: [
      'https://outlook.office.com/IMAP.AccessAsUser.All',
      'https://outlook.office.com/SMTP.Send',
    ],
    calendar: [`${GRAPH}Calendars.ReadWrite`],
    files: [`${GRAPH}Files.Read`],
    team: [`${GRAPH}GroupMember.Read.All`, `${GRAPH}User.Read.All`],
  },
};
/** Microsoft gives a separate key for mail and for everything else; Google one for all. */
const keyFor = (provider: Provider, use: OwnUse) =>
  provider === 'microsoft' && use === 'mail' ? 'mail' : 'rest';

/* ------------------------------------------------------------------ the business's own app */

interface OwnApp {
  clientId: string;
  secret: string;
  /** Microsoft: the company's directory, or "common" for any account. */
  tenant: string;
}
const appKey = (provider: Provider) => `own_app:${provider}`;
const accountKey = (id: string) => `own_account:${id}`;
const providerSchema = z.enum(['google', 'microsoft'], { error: 'choose Google or Microsoft' });

const appSchemas = {
  google: z
    .object({
      clientId: z
        .string()
        .trim()
        .max(200)
        .regex(
          /^[0-9a-z-]+\.apps\.googleusercontent\.com$/i,
          'the Client ID from Google ends with .apps.googleusercontent.com',
        ),
      secret: z.string().trim().min(8, 'paste the Client secret too').max(200),
    })
    .strict(),
  microsoft: z
    .object({
      clientId: z.guid('the Application (client) ID looks like 1a2b3c4d-…, 36 characters').trim(),
      tenant: z
        .union([z.literal(''), z.guid('the Directory (tenant) ID is 36 characters')])
        .optional(),
    })
    .strict(),
};

function readApp(ctx: Ctx, provider: Provider): OwnApp | null {
  const saved = readSecret(ctx, appKey(provider));
  return saved === null ? null : (JSON.parse(saved) as OwnApp);
}

function needApp(ctx: Ctx, provider: Provider): OwnApp {
  const app = readApp(ctx, provider);
  if (app === null) {
    throw new SamError(
      'CONFLICT',
      `Enter your own ${PROVIDER_NAMES[provider]} app first, in Settings > Google and Microsoft`,
    );
  }
  return app;
}

export interface OwnAccount {
  id: string;
  provider: Provider;
  email: string;
  personal: boolean;
  uses: OwnUse[];
  /** Why it stopped working, in plain words, or null. */
  problem: string | null;
  createdAt: string;
}
interface AccountRow {
  id: string;
  provider: Provider;
  subject: string;
  email: string;
  personal: number;
  uses: string;
  problem: string | null;
  created_at: string;
}
const fromRow = (r: AccountRow): OwnAccount => ({
  id: r.id,
  provider: r.provider,
  email: r.email,
  personal: r.personal === 1,
  uses: JSON.parse(r.uses) as OwnUse[],
  problem: r.problem,
  createdAt: r.created_at,
});

export function listOwnAccounts(ctx: Ctx, use?: OwnUse): OwnAccount[] {
  return (ctx.db.prepare('SELECT * FROM own_accounts ORDER BY email').all() as AccountRow[])
    .map(fromRow)
    .filter((a) => use === undefined || a.uses.includes(use));
}

export function getOwnAccount(ctx: Ctx, id: string): OwnAccount {
  const r = ctx.db.prepare('SELECT * FROM own_accounts WHERE id = ?').get(id) as
    AccountRow | undefined;
  if (r === undefined) throw new SamError('NOT_FOUND', 'That account is not connected any more');
  return fromRow(r);
}

export interface OwnAppStatus {
  provider: Provider;
  /** Null while there is no app. */
  clientId: string | null;
  tenant: string | null;
  accounts: OwnAccount[];
}

export const ownApps = (ctx: Ctx): OwnAppStatus[] =>
  (['google', 'microsoft'] as const).map((provider) => {
    const app = readApp(ctx, provider);
    return {
      provider,
      clientId: app?.clientId ?? null,
      tenant:
        provider === 'microsoft' && app !== null && app.tenant !== 'common' ? app.tenant : null,
      accounts: listOwnAccounts(ctx).filter((a) => a.provider === provider),
    };
  });

export function saveOwnApp(ctx: Ctx, provider: unknown, input: unknown): OwnAppStatus[] {
  const p = parseInput(providerSchema, provider, 'provider');
  const v = parseInput(appSchemas[p], input, `${PROVIDER_NAMES[p]} app`);
  const app: OwnApp = {
    clientId: v.clientId,
    secret: 'secret' in v ? v.secret : '',
    tenant: 'tenant' in v && v.tenant ? v.tenant.toLowerCase() : 'common',
  };
  saveSecret(ctx, appKey(p), JSON.stringify(app));
  audit(ctx, {
    action: 'own_app.saved',
    objectType: 'own_app',
    objectId: p,
    summary: `Saved the business’s own ${PROVIDER_NAMES[p]} app`,
  });
  return ownApps(ctx);
}

/** Forgets the app, after its accounts are disconnected. */
export function removeOwnApp(ctx: Ctx, provider: unknown): OwnAppStatus[] {
  const p = parseInput(providerSchema, provider, 'provider');
  if (listOwnAccounts(ctx).some((a) => a.provider === p)) {
    throw new SamError('CONFLICT', 'Disconnect its accounts first');
  }
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(appKey(p));
  ctx.db.prepare('DELETE FROM own_sign_ins WHERE provider = ?').run(p);
  audit(ctx, {
    action: 'own_app.removed',
    objectType: 'own_app',
    objectId: p,
    summary: `Removed the business’s own ${PROVIDER_NAMES[p]} app`,
  });
  return ownApps(ctx);
}

/* ------------------------------------------------------------------ signing in */

interface Flow {
  provider: Provider;
  /** What to connect; null when someone signs in to SAM itself. */
  uses: OwnUse[] | null;
  accountId: string | null;
  verifier: string;
  nonce: string;
  redirect: string;
  until: number;
  ticket: string;
  result:
    | { state: 'waiting' }
    | { state: 'failed'; message: string }
    | { state: 'connected'; accountId: string; missing: OwnUse[] }
    | { state: 'person'; person: Person };
}
const MINUTES = 10;
const MAX_WAITING = 50;
/** Sign-ins under way, by the "state" only this computer and the provider know. */
const flows = new Map<string, Flow>();
const random = () => randomBytes(32).toString('base64url');

export interface OwnSignInStart {
  /** The page at Google or Microsoft to open. */
  url: string;
  /** What the window that asked shows to hear how it went. */
  ticket: string;
}

/** Begins a sign-in. `origin` is the address SAM is open at on this computer. */
export function startOwnFlow(
  ctx: Ctx,
  input: { provider: unknown; origin: string; uses: unknown; accountId?: string },
): OwnSignInStart {
  const provider = parseInput(providerSchema, input.provider, 'provider');
  const app = needApp(ctx, provider);
  const chosen =
    input.uses === null
      ? null
      : parseInput(
          z.array(z.enum(OWN_USES)).min(1, 'choose what SAM may use it for'),
          input.uses,
          'choice',
        );
  const again = input.accountId === undefined ? null : getOwnAccount(ctx, input.accountId);
  if (again !== null && again.provider !== provider) {
    throw new SamError('VALIDATION', 'That is an account of the other company');
  }
  const uses = chosen === null ? null : [...new Set([...chosen, ...(again?.uses ?? [])])];
  const { port } = new URL(input.origin);
  // Microsoft only accepts "localhost" without its port written down; Google takes the number.
  const redirect = `http://${provider === 'google' ? '127.0.0.1' : 'localhost'}${port === '' ? '' : `:${port}`}${OWN_SIGN_IN_PATH}`;
  const now = ctx.now().getTime();
  for (const [k, f] of flows) if (f.until < now) flows.delete(k);
  const oldest = flows.keys().next().value;
  if (flows.size >= MAX_WAITING && oldest !== undefined) flows.delete(oldest);
  const state = random();
  const flow: Flow = {
    provider,
    uses,
    accountId: again?.id ?? null,
    verifier: random(),
    nonce: random(),
    redirect,
    until: now + MINUTES * 60_000,
    ticket: random(),
    result: { state: 'waiting' },
  };
  flows.set(state, flow);
  const url = new URL(
    provider === 'google'
      ? 'https://accounts.google.com/o/oauth2/v2/auth'
      : `https://login.microsoftonline.com/${app.tenant}/oauth2/v2.0/authorize`,
  );
  const lasting = uses !== null;
  const scope = [
    'openid',
    'email',
    'profile',
    ...(provider === 'microsoft' && lasting ? ['offline_access'] : []),
    ...(uses ?? []).flatMap((u) => SCOPES[provider][u]),
  ];
  url.search = new URLSearchParams({
    client_id: app.clientId,
    response_type: 'code',
    redirect_uri: redirect,
    scope: scope.join(' '),
    state,
    nonce: flow.nonce,
    code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
    code_challenge_method: 'S256',
    // Google only gives a lasting key when it asks again.
    ...(provider === 'google' && lasting
      ? { access_type: 'offline', prompt: 'consent select_account' }
      : { prompt: 'select_account' }),
    ...(again === null ? {} : { login_hint: again.email }),
  }).toString();
  return { url: url.href, ticket: flow.ticket };
}

const flowOf = (ctx: Ctx, ticket: string): [string, Flow] | undefined =>
  [...flows].find(([, f]) => f.ticket === ticket && f.until >= ctx.now().getTime());

export type OwnFlowStatus = Exclude<Flow['result'], { state: 'person' }>;

/** How a connection is going, for the window that started it. */
export function ownFlowStatus(ctx: Ctx, ticket: string): OwnFlowStatus {
  const flow = flowOf(ctx, ticket)?.[1];
  if (flow === undefined || flow.result.state === 'person') {
    return { state: 'failed', message: 'That took too long. Please start again.' };
  }
  return flow.result;
}

/** Who signed in, once, for the window that asked; null while it is not done. */
export function takeSignedIn(
  ctx: Ctx,
  ticket: string,
): { provider: Provider; person: Person } | null {
  const found = flowOf(ctx, ticket);
  if (found?.[1].uses !== null) {
    throw new SamError('UNAUTHORIZED', 'That took too long. Please start again.');
  }
  const { result, provider } = found[1];
  if (result.state === 'waiting') return null;
  if (result.state !== 'person') {
    flows.delete(found[0]);
    throw new SamError(
      'UNAUTHORIZED',
      result.state === 'failed' ? result.message : 'Please start again.',
    );
  }
  return { provider, person: result.person };
}
/** Uses up a sign-in, so it never works twice. */
export function endSignedIn(ctx: Ctx, ticket: string): void {
  const found = flowOf(ctx, ticket);
  if (found !== undefined) flows.delete(found[0]);
}

const tokenUrl = (provider: Provider, app: OwnApp) =>
  provider === 'google'
    ? 'https://oauth2.googleapis.com/token'
    : `https://login.microsoftonline.com/${app.tenant}/oauth2/v2.0/token`;
const appFields = (provider: Provider, app: OwnApp) => ({
  client_id: app.clientId,
  ...(provider === 'google' ? { client_secret: app.secret } : {}),
});

interface Tokens {
  refresh: string;
  access: Record<string, { token: string; until: number }>;
}
const readTokens = (ctx: Ctx, id: string): Tokens | null => {
  const saved = readSecret(ctx, accountKey(id));
  return saved === null ? null : (JSON.parse(saved) as Tokens);
};
const accessOf = (ctx: Ctx, body: Record<string, unknown>) => {
  const seconds = Number(body.expires_in);
  return {
    token: text(body.access_token) ?? '',
    until: ctx.now().getTime() + (Number.isFinite(seconds) ? Math.min(seconds, 86_400) : 0) * 1000,
  };
};

/**
 * The browser came back from Google or Microsoft. Everything in the address may be made up, so
 * only a sign-in that began here, a moment ago, counts, and only once.
 */
export async function finishOwnFlow(
  ctx: Ctx,
  params: { state: string | null; code: string | null; error: string | null },
  deps: OutsideDeps = {},
): Promise<{ ok: boolean; message: string }> {
  const flow = params.state === null ? undefined : flows.get(params.state);
  if (flow?.result.state !== 'waiting' || flow.until < ctx.now().getTime() || busy.has(flow)) {
    return { ok: false, message: 'This sign-in is not waiting any more. Start again in SAM.' };
  }
  busy.add(flow);
  const name = PROVIDER_NAMES[flow.provider];
  try {
    if (params.error !== null || params.code === null) {
      throw new SamError(
        'CONFLICT',
        params.error === 'access_denied'
          ? `The permission was not given, so nothing is connected.`
          : `${name} did not finish the sign-in. Please start again.`,
      );
    }
    flow.result = await exchange(ctx, flow, params.code, deps);
    return {
      ok: true,
      message:
        flow.uses === null ? `${name} says it is you.` : `Your ${name} account is connected.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    flow.result = { state: 'failed', message };
    return { ok: false, message };
  }
}
const busy = new WeakSet<Flow>();

async function exchange(
  ctx: Ctx,
  flow: Flow,
  code: string,
  deps: OutsideDeps,
): Promise<Flow['result']> {
  const { provider, uses } = flow;
  const name = PROVIDER_NAMES[provider];
  const app = needApp(ctx, provider);
  // Microsoft gives a key for one of its services at a time; the others follow when needed.
  const first = uses?.[0];
  const answer = await askOutside(
    name,
    tokenUrl(provider, app),
    {
      form: {
        ...appFields(provider, app),
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.redirect,
        code_verifier: flow.verifier,
        ...(provider === 'microsoft'
          ? {
              scope: [
                'openid email profile',
                ...(first === undefined ? [] : ['offline_access', ...SCOPES.microsoft[first]]),
              ].join(' '),
            }
          : {}),
      },
    },
    deps,
  );
  if (answer.status !== 200) throw signInProblem(name, answer);
  const person = await checkIdToken(
    ctx,
    provider,
    answer.body.id_token,
    { clientId: app.clientId, nonce: flow.nonce, tenant: app.tenant },
    deps,
  );
  if (uses === null) return { state: 'person', person };
  // On Google's page people can leave a box unticked.
  const given = provider === 'google' ? (text(answer.body.scope) ?? '').split(' ') : null;
  const got = uses.filter(
    (u) => given === null || SCOPES.google[u].every((s) => given.includes(s)),
  );
  if (got.length === 0) {
    throw new SamError(
      'CONFLICT',
      `None of the boxes on ${name}’s page were ticked, so SAM may not do anything. Start again and tick them.`,
    );
  }
  const refresh = text(answer.body.refresh_token);
  if (refresh === null || first === undefined) {
    throw new SamError('CONFLICT', `${name} gave no lasting permission. Please start again.`);
  }
  return {
    state: 'connected',
    accountId: saveAccount(ctx, flow, person, got, {
      refresh,
      access: { [keyFor(provider, first)]: accessOf(ctx, answer.body) },
    }),
    missing: uses.filter((u) => !got.includes(u)),
  };
}

function saveAccount(ctx: Ctx, flow: Flow, person: Person, uses: OwnUse[], tokens: Tokens): string {
  const { provider } = flow;
  const at = timestamp(ctx);
  return ctx.db.transaction(() => {
    const known = ctx.db
      .prepare('SELECT id FROM own_accounts WHERE provider = ? AND subject = ?')
      .get(provider, person.subject) as { id: string } | undefined;
    if (flow.accountId !== null && known?.id !== flow.accountId) {
      throw new SamError(
        'CONFLICT',
        `That is another account (${person.email}). Sign in with the one you are renewing.`,
      );
    }
    const id = known?.id ?? ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO own_accounts (id, provider, subject, email, personal, uses, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET email = excluded.email, personal = excluded.personal,
           uses = excluded.uses, problem = NULL, updated_at = excluded.updated_at`,
      )
      .run(
        id,
        provider,
        person.subject,
        person.email,
        person.subject.startsWith(`${PERSONAL_TENANT}/`) ? 1 : 0,
        JSON.stringify(uses),
        at,
        at,
      );
    saveSecret(ctx, accountKey(id), JSON.stringify(tokens));
    audit(ctx, {
      action: 'own_account.connected',
      objectType: 'own_account',
      objectId: id,
      summary: `Connected the ${PROVIDER_NAMES[provider]} account ${person.email}`,
    });
    return id;
  })();
}

function signInProblem(name: string, answer: { status: number; body: Record<string, unknown> }) {
  return answer.body.error === 'invalid_client' || answer.body.error === 'unauthorized_client'
    ? new SamError(
        'CONFLICT',
        name === 'Google'
          ? 'Google does not accept the Client ID and secret. Check both in Settings > Google and Microsoft.'
          : 'Microsoft does not accept your app. Check its ID, and that “Allow public client flows” is on.',
      )
    : outsideProblem(name, answer);
}

/* ------------------------------------------------------------------ using it */

const ENDED: Record<Provider, string> = {
  google:
    'Google ended this sign-in. Sign in again in Settings > Google and Microsoft. If this happens every 7 days, your Google app is still set to “Testing”: in Google Cloud, open Google Auth Platform, then Audience, and press “Publish app” (or choose “Internal” with Google Workspace).',
  microsoft:
    'Microsoft ended this sign-in, for example after a new password. Sign in again in Settings > Google and Microsoft.',
};

/** One renewal at a time for each account: Microsoft gives a new lasting key every time. */
const renewing = new Map<string, Promise<string>>();

/** A key that works now for one use of an account, renewed quietly when it has run out. */
export async function ownAccessToken(
  ctx: Ctx,
  id: string,
  use: OwnUse,
  deps: OutsideDeps = {},
): Promise<string> {
  const account = getOwnAccount(ctx, id);
  if (!account.uses.includes(use)) {
    throw new SamError(
      'CONFLICT',
      `SAM may not use ${account.email} for this yet. Allow it in Settings > Google and Microsoft.`,
    );
  }
  const slot = keyFor(account.provider, use);
  const saved = readTokens(ctx, id)?.access[slot];
  if (saved !== undefined && saved.token !== '' && saved.until - 120_000 > ctx.now().getTime()) {
    return saved.token;
  }
  if (account.problem !== null) throw new SamError('CONFLICT', account.problem);
  const before = renewing.get(id);
  if (before !== undefined) {
    await before.catch(() => undefined);
    return ownAccessToken(ctx, id, use, deps);
  }
  const run = renew(ctx, account, use, slot, deps).finally(() => {
    renewing.delete(id);
  });
  renewing.set(id, run);
  return run;
}

async function renew(
  ctx: Ctx,
  account: OwnAccount,
  use: OwnUse,
  slot: string,
  deps: OutsideDeps,
): Promise<string> {
  const { provider, id } = account;
  const name = PROVIDER_NAMES[provider];
  const app = needApp(ctx, provider);
  const tokens = readTokens(ctx, id);
  if (tokens === null) {
    throw new SamError(
      'CONFLICT',
      `The key of ${account.email} can’t be opened on this computer. Sign in again in Settings > Google and Microsoft.`,
    );
  }
  const answer = await askOutside(
    name,
    tokenUrl(provider, app),
    {
      form: {
        ...appFields(provider, app),
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh,
        ...(provider === 'microsoft'
          ? { scope: ['offline_access', ...SCOPES.microsoft[use]].join(' ') }
          : {}),
      },
    },
    deps,
  );
  if (answer.status !== 200) {
    const why = answer.body.error;
    if (why === 'invalid_grant' || why === 'interaction_required' || why === 'consent_required') {
      ctx.db
        .prepare('UPDATE own_accounts SET problem = ?, updated_at = ? WHERE id = ?')
        .run(ENDED[provider], timestamp(ctx), id);
      throw new SamError('CONFLICT', ENDED[provider]);
    }
    throw signInProblem(name, answer);
  }
  const access = accessOf(ctx, answer.body);
  if (access.token === '') throw new SamError('CONFLICT', `${name} gave no key. SAM tries again.`);
  // It may have been disconnected while the request was on its way.
  if (ctx.db.prepare('SELECT 1 FROM own_accounts WHERE id = ?').get(id) !== undefined) {
    saveSecret(
      ctx,
      accountKey(id),
      JSON.stringify({
        refresh: text(answer.body.refresh_token) ?? tokens.refresh,
        access: { ...tokens.access, [slot]: access },
      } satisfies Tokens),
    );
  }
  return access.token;
}

/** Forgets an account and gives its permission back. Not while a mailbox or calendar uses it. */
export async function disconnectOwnAccount(
  ctx: Ctx,
  id: string,
  deps: OutsideDeps = {},
): Promise<{ note: string }> {
  const account = getOwnAccount(ctx, id);
  if (listMailboxes(ctx).some((m) => m.accountId === id)) {
    throw new SamError(
      'CONFLICT',
      `The mailbox ${account.email} uses this account. Take the mailbox out first, or connect it with an app password.`,
    );
  }
  const calendar = readSecret(ctx, CALENDAR_KEY);
  if (calendar !== null && (JSON.parse(calendar) as { accountId?: string }).accountId === id) {
    throw new SamError(
      'CONFLICT',
      `Your calendar uses this account. Disconnect the calendar first, under Bookings.`,
    );
  }
  const tokens = readTokens(ctx, id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM own_accounts WHERE id = ?').run(id);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(accountKey(id));
    audit(ctx, {
      action: 'own_account.disconnected',
      objectType: 'own_account',
      objectId: id,
      summary: `Disconnected the ${PROVIDER_NAMES[account.provider]} account ${account.email}`,
    });
  })();
  if (account.provider === 'microsoft') {
    return {
      note: 'SAM has forgotten this account. To take the permission away at Microsoft too, open “My Apps” (or, for a personal account, “Apps and services you’ve given access”) and remove it there.',
    };
  }
  const taken =
    tokens !== null &&
    (await askOutside(
      'Google',
      'https://oauth2.googleapis.com/revoke',
      { form: { token: tokens.refresh } },
      deps,
    ).then(
      (a) => a.status === 200,
      () => false,
    ));
  return {
    note: taken
      ? 'SAM has forgotten this account, and Google took the permission away.'
      : 'SAM has forgotten this account, but Google could not be told. Take the permission away in your Google Account, under Security.',
  };
}

import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import { looksSecret } from '../util/secretText.js';
import type { ActionRegistry } from './actions.js';
import { withReview } from './aiReview.js';
import { definitionSchema, type WorkflowDefinition } from './definition.js';
import { tablesUsed } from './lookupTables.js';
import { missingShared, sharedTags } from './sharedValues.js';
import { createWorkflow, getWorkflow, type Workflow } from './store.js';

/**
 * Copying an automation, and moving one to another SAM as a file. The file holds the
 * automation and the names of what it points at (lists, email templates, pipelines), so it
 * can be joined up with the ones of the same name at the other end. It never holds a secret:
 * connected accounts aren't part of an automation, and keys typed into its steps are blanked.
 */
const FORMAT = 'sam-automation';
const FORMAT_VERSION = 1;

/** What an automation can point at by id, and how to find each by name. */
const KINDS = {
  list: 'SELECT id, name FROM segments',
  'email template': 'SELECT id, name FROM email_templates',
  pipeline: 'SELECT id, name FROM pipelines',
  'pipeline stage': `SELECT s.id, p.name || ': ' || s.name AS name
    FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id`,
  'team member': 'SELECT id, name FROM users',
  automation: 'SELECT id, name FROM workflows',
  'AI agent': 'SELECT id, name FROM ai_agents',
  // These two are used by name, so they are found in the steps themselves (see exportWorkflow).
  table: 'SELECT id, name FROM lookup_tables',
  'shared value': 'SELECT name AS id, name FROM shared_values',
} as const;
type Kind = keyof typeof KINDS;
const KIND_NAMES = Object.keys(KINDS) as [Kind, ...Kind[]];

const fileSchema = z.object({
  format: z.literal(FORMAT),
  version: z.number().int(),
  name: z.string().trim().min(1).max(100),
  definition: definitionSchema,
  uses: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        kind: z.enum(KIND_NAMES),
        name: z.string().max(300),
      }),
    )
    .max(500),
  /** What was left out to keep it private, in plain words. */
  blanked: z.array(z.string().max(300)).max(500),
});
export type AutomationFile = z.infer<typeof fileSchema>;

/** Rebuilds plain JSON with every text (and the name it sits under) passed through `change`. */
function mapTexts(
  value: unknown,
  change: (text: string, key: string) => string,
  key = '',
): unknown {
  if (typeof value === 'string') return change(value, key);
  if (Array.isArray(value)) return value.map((v) => mapTexts(v, change, key));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, change, k)]));
  }
  return value;
}

/** "Name copy", "Name copy 2"...: the first one not taken yet. */
function freeName(ctx: Ctx, wanted: string): string {
  const taken = ctx.db.prepare('SELECT 1 FROM workflows WHERE name = ?');
  for (let i = 1; ; i += 1) {
    const end = i === 1 ? '' : ` ${String(i)}`;
    const name = `${wanted.slice(0, 100 - end.length).trim()}${end}`;
    if (taken.get(name) === undefined) return name;
  }
}

/** A copy of an automation, switched off. */
export function duplicateWorkflow(ctx: Ctx, registry: ActionRegistry, id: string): Workflow {
  const wf = getWorkflow(ctx, id);
  return createWorkflow(ctx, registry, {
    name: freeName(ctx, `${wf.name.slice(0, 90)} copy`),
    definition: withReview(wf.definition),
  });
}

const SECRET_NAME =
  /(api[-_ ]?key|access[-_ ]?key|token|secret|passw(or)?d|authori[sz]ation|credential|signature)|^(key|auth|sig|pwd)$/i;
/** Headers that never hold a secret; every other one is blanked. */
const PLAIN_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);
/** A web address without a sign-in, a webhook's private path, or keys in it. */
function plainUrl(url: string): string {
  const [, scheme = '', host = '', path = '', query] =
    /^(\w+:\/\/)?([^/?#]*)([^?#]*)(?:\?([^#]*))?/.exec(url) ?? [];
  const cleanPath = /hook/i.test(host + path)
    ? '/'
    : path
        .split('/')
        .map((part) => (looksSecret(part) ? '' : part))
        .join('/');
  const cleanQuery = query
    ?.split('&')
    .map((pair) => {
      const [name = '', ...value] = pair.split('=');
      return SECRET_NAME.test(name) || looksSecret(value.join('=')) ? `${name}=` : pair;
    })
    .join('&');
  return `${scheme}${host.slice(host.lastIndexOf('@') + 1)}${cleanPath}${cleanQuery === undefined ? '' : `?${cleanQuery}`}`;
}

const WEB_ACTIONS = new Set(['web_request', 'read_web_page']);

/** An action's settings with anything secret blanked, telling `note` what was. */
function plainParams(
  action: string,
  params: Record<string, unknown>,
  note: (what: string) => void,
): Record<string, unknown> {
  const web = WEB_ACTIONS.has(action);
  return Object.fromEntries(
    Object.entries(params).map(([name, value]) => {
      if (action === 'for_each' && name === 'params' && typeof params.action === 'string') {
        return [name, plainParams(params.action, value as Record<string, unknown>, note)];
      }
      const clean = mapTexts(value, (text, key) => {
        const plain =
          web && name === 'url'
            ? plainUrl(text)
            : web && name === 'headers'
              ? PLAIN_HEADERS.has(key.toLowerCase())
                ? text
                : ''
              : SECRET_NAME.test(key) || (web && looksSecret(text))
                ? ''
                : text;
        if (plain !== text) {
          note(name === 'url' ? 'part of the web address' : `“${key === '' ? name : key}”`);
        }
        return plain;
      });
      return [name, clean];
    }),
  );
}

/** An automation as a file to keep or to bring into another SAM. */
export function exportWorkflow(ctx: Ctx, registry: ActionRegistry, id: string): AutomationFile {
  const wf = getWorkflow(ctx, id);
  const blanked: string[] = [];
  const definition: WorkflowDefinition = {
    ...wf.definition,
    nodes: wf.definition.nodes.map((node) => {
      if (node.type !== 'action' || node.params === undefined) return node;
      const step = node.label ?? registry.get(node.action)?.label ?? node.action;
      return {
        ...node,
        params: plainParams(node.action, node.params, (what) => {
          blanked.push(`${what.slice(0, 120)} in the step “${step}”`);
        }),
      };
    }),
  };
  const texts = new Set<string>();
  mapTexts(definition, (text) => {
    texts.add(text);
    return text;
  });
  const uses: AutomationFile['uses'] = [
    ...tablesUsed(ctx, definition).map((t) => ({ id: t.id, kind: 'table' as const, name: t.name })),
    ...[...sharedTags(definition)].map((n) => ({ id: n, kind: 'shared value' as const, name: n })),
  ];
  for (const kind of KIND_NAMES) {
    if (kind === 'table' || kind === 'shared value') continue;
    uses.push(
      ...(ctx.db.prepare(KINDS[kind]).all() as { id: string; name: string }[])
        .filter((r) => texts.has(r.id))
        .map((r) => ({ id: r.id, kind, name: r.name })),
    );
  }
  return { format: FORMAT, version: FORMAT_VERSION, name: wf.name, definition, uses, blanked };
}

/** The contact fields an automation reads or writes, such as "renewal" for {{custom.renewal}}. */
export function customFieldsUsed(def: WorkflowDefinition): Set<string> {
  const used = new Set<string>();
  mapTexts(def, (text, key) => {
    const whole = /^custom\.(\w+)$/.exec(text)?.[1];
    if (whole !== undefined) used.add(whole);
    if (key === 'saveTo') used.add(text);
    for (const m of text.matchAll(/\{\{\s*custom\.(\w+)/g)) used.add(m[1] ?? '');
    return text;
  });
  for (const node of def.nodes) {
    if (node.type !== 'action') continue;
    const repeated = node.action === 'for_each';
    const action = repeated ? node.params?.action : node.action;
    const params = (repeated ? node.params?.params : node.params) as
      { custom?: unknown } | undefined;
    if (action === 'update_contact') for (const k of Object.keys(params?.custom ?? {})) used.add(k);
  }
  return used;
}

export interface ImportedWorkflow {
  workflow: Workflow;
  /** What to fill in before switching it on. */
  notes: string[];
}

/**
 * Brings in an automation from a file, always switched off. Anything it points at that this
 * workspace doesn't have is listed, all at once, so it can be made first.
 */
export function importWorkflow(ctx: Ctx, registry: ActionRegistry, text: string): ImportedWorkflow {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const head = data as { format?: unknown; version?: unknown } | null;
  if (typeof head !== 'object' || head?.format !== FORMAT) {
    throw new SamError('VALIDATION', 'This is not an automation file downloaded from SAM');
  }
  if (typeof head.version === 'number' && head.version > FORMAT_VERSION) {
    throw new SamError(
      'VALIDATION',
      'This file was made by a newer SAM. Update this one, then import it again.',
    );
  }
  const file = parseInput(fileSchema, data, 'automation file');

  const missing: string[] = [];
  const here = new Map<string, string>();
  for (const use of file.uses) {
    const rows = ctx.db.prepare(KINDS[use.kind]).all() as { id: string; name: string }[];
    const match =
      rows.find((r) => r.id === use.id) ??
      rows.find((r) => r.name.toLowerCase() === use.name.toLowerCase());
    if (match === undefined) missing.push(`there is no ${use.kind} called “${use.name}”`);
    else here.set(use.id, match.id);
  }
  const definition = mapTexts(file.definition, (t, key) => {
    const id = here.get(t) ?? t;
    if (
      key === 'templateId' &&
      !file.uses.some((u) => u.id === t) &&
      ctx.db.prepare('SELECT 1 FROM email_templates WHERE id = ?').get(id) === undefined
    ) {
      missing.push('a step sends an email template that is not here');
    }
    return id;
  }) as WorkflowDefinition;
  const fields = new Set(listCustomFields(ctx, 'contact').map((f) => f.key));
  for (const key of customFieldsUsed(definition)) {
    if (!fields.has(key)) missing.push(`contacts have no field called “${key}”`);
  }
  // Asked of the steps too, so a changed file can't leave a shared value out.
  for (const name of missingShared(ctx, definition)) {
    missing.push(`there is no shared value called “${name}”`);
  }
  if (missing.length > 0) {
    throw new SamError(
      'VALIDATION',
      `This automation needs things this workspace doesn't have yet: ${[...new Set(missing)].join('; ')}. Add them, then import the file again.`,
    );
  }
  const workflow = createWorkflow(ctx, registry, {
    name: freeName(ctx, file.name),
    definition: withReview(definition),
  });
  return {
    workflow,
    notes: file.blanked.map((b) => `Fill in ${b}: it was left out of the file to keep it private.`),
  };
}

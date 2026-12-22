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
import { audit } from '../team/audit.js';
import {
  createWorkflow,
  getWorkflow,
  getWorkflowVersion,
  listWorkflows,
  listWorkflowVersions,
  updateWorkflow,
  type Workflow,
} from './store.js';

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
  'connected account': "SELECT id, app || ': ' || name AS name FROM app_accounts",
  'PDF layout': 'SELECT id, name FROM pdf_layouts',
  // These two are used by name, so they are found in the steps themselves (see exportWorkflow).
  table: 'SELECT id, name FROM lookup_tables',
  'shared value': 'SELECT name AS id, name FROM shared_values',
} as const;
type Kind = keyof typeof KINDS;
const KIND_NAMES = Object.keys(KINDS) as [Kind, ...Kind[]];

/** What a step can point at, by name and id, a few of each kind. */
export function nameList(ctx: Ctx): Record<string, { id: string; name: string }[]> {
  return Object.fromEntries(
    KIND_NAMES.filter((k) => k !== 'team member').map((kind) => [
      kind,
      ctx.db.prepare(`${KINDS[kind]} LIMIT 15`).all() as { id: string; name: string }[],
    ]),
  );
}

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
export function plainParams(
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

/** What an automation points at, with the names to find it by elsewhere. */
function usesOf(ctx: Ctx, definition: WorkflowDefinition): AutomationFile['uses'] {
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
  return uses;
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
  const uses = usesOf(ctx, definition);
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

/**
 * Points an automation from elsewhere at this workspace's own lists, emails and so on: the
 * same one, or one of the same name. Says what isn't here.
 */
function joinUp(
  ctx: Ctx,
  from: WorkflowDefinition,
  uses: AutomationFile['uses'],
): { definition: WorkflowDefinition; missing: string[] } {
  const missing: string[] = [];
  const here = new Map<string, string>();
  for (const use of uses) {
    const rows = ctx.db.prepare(KINDS[use.kind]).all() as { id: string; name: string }[];
    const match =
      rows.find((r) => r.id === use.id) ??
      rows.find((r) => r.name.toLowerCase() === use.name.toLowerCase());
    if (match === undefined) missing.push(`there is no ${use.kind} called “${use.name}”`);
    else here.set(use.id, match.id);
  }
  const definition = mapTexts(from, (t, key) => {
    const id = here.get(t) ?? t;
    if (
      key === 'templateId' &&
      !uses.some((u) => u.id === t) &&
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
  return { definition, missing: [...new Set(missing)] };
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

  const { definition, missing } = joinUp(ctx, file.definition, file.uses);
  if (missing.length > 0) {
    throw new SamError(
      'VALIDATION',
      `This automation needs things this workspace doesn't have yet: ${missing.join('; ')}. Add them, then import the file again.`,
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

export interface Move {
  id: string;
  name: string;
  /** "new": not in the real SAM yet. "same": nothing to move. */
  state: 'new' | 'different' | 'same';
  /** Someone changed it in the real SAM since the practice copy was made. */
  changedThere: boolean;
  /** What the real SAM doesn't have yet. */
  missing: string[];
  before: WorkflowDefinition | null;
  after: WorkflowDefinition;
}

/** How an automation in the practice copy differs from the one in the real SAM. */
export function compareWithReal(practice: Ctx, real: Ctx, id: string): Move {
  const wf = getWorkflow(practice, id);
  const join = (def: WorkflowDefinition) => joinUp(real, def, usesOf(practice, def));
  const { definition: after, missing } = join(wf.definition);
  const there = listWorkflows(real).find((w) => w.id === id);
  const text = JSON.stringify(there?.definition);
  // Before it was copied or last moved, the real one was one of the copy's own versions.
  const known = listWorkflowVersions(practice, id).some(
    (v) => JSON.stringify(join(getWorkflowVersion(practice, id, v.version)).definition) === text,
  );
  return {
    id,
    name: wf.name,
    state: there === undefined ? 'new' : text === JSON.stringify(after) ? 'same' : 'different',
    changedThere: there !== undefined && !known,
    missing,
    before: there?.definition ?? null,
    after,
  };
}

/**
 * Brings an automation from the practice copy into the real SAM. A new one arrives switched
 * off; a changed one becomes the newest version there, and waits for a colleague's look when
 * the business asks for one.
 */
export function moveToReal(
  practice: Ctx,
  real: Ctx,
  registry: ActionRegistry,
  id: string,
  options: { evenIfChanged?: boolean } = {},
): Workflow {
  const move = compareWithReal(practice, real, id);
  if (move.missing.length > 0) {
    throw new SamError(
      'VALIDATION',
      `The real SAM needs this first: ${move.missing.join('; ')}. Add it there, then move the automation again.`,
    );
  }
  if (move.state === 'same') throw new SamError('CONFLICT', 'The real one is the same already');
  if (move.changedThere && options.evenIfChanged !== true) {
    throw new SamError(
      'CONFLICT',
      'Someone changed this automation in the real SAM since the practice copy was made. Look at the differences, then say if yours should take its place.',
    );
  }
  const wf =
    move.state === 'new'
      ? // The same id in both, so the next move finds it again.
        createWorkflow({ ...real, newId: () => id }, registry, {
          name: freeName(real, move.name),
          definition: move.after,
        })
      : updateWorkflow(real, registry, id, { definition: move.after });
  audit(real, {
    action: 'automation.moved',
    objectType: 'workflow',
    objectId: id,
    summary: `Moved “${wf.name}” over from the practice copy`,
  });
  return wf;
}

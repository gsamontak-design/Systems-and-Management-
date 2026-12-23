import { z } from 'zod';
import { SamError } from '../errors.js';
import { customFieldsUsed } from '../workflows/share.js';
import { liveDefinitions } from '../workflows/uses.js';
import type { Ctx } from './context.js';
import {
  listCustomFields,
  OBJECT_TABLES,
  OBJECT_TYPES,
  type CustomFieldDef,
  type ObjectType,
} from './customFields.js';
import { parseFormula } from './formula.js';
import { notFound, parseInput } from './validation.js';

/**
 * Where a custom field is used, asked before it is changed or deleted, so nothing that
 * depends on it breaks without anyone knowing.
 */
export interface FieldUse {
  /** What uses it, in plain words: "List", "Automation", "Email"... */
  kind: string;
  name: string;
}
export interface FieldUses {
  uses: FieldUse[];
  /** How many records have something in it. */
  records: number;
}

export function getCustomField(ctx: Ctx, id: string): CustomFieldDef {
  const def = OBJECT_TYPES.flatMap((t) => listCustomFields(ctx, t)).find((f) => f.id === id);
  if (def === undefined) throw notFound('Field', id);
  return def;
}

const EMAILS: [kind: string, sql: string][] = [
  ['Email', "SELECT name, subject || ' ' || body AS text FROM email_templates"],
  ['Saved email block', 'SELECT name, body AS text FROM email_saved_blocks'],
];

/** Places whose stored text names a field as custom.<key>, per kind of record. */
const PLACES: Record<ObjectType, [kind: string, sql: string][]> = {
  contact: [
    ['List', 'SELECT name, filter AS text FROM segments'],
    ['Lead score rule', 'SELECT name, filter AS text FROM score_rules WHERE filter IS NOT NULL'],
    ['Form', 'SELECT name, definition AS text FROM forms WHERE archived_at IS NULL'],
    ...EMAILS,
    ['Snippet', 'SELECT shortcut AS name, body AS text FROM snippets'],
    ['Call script', 'SELECT name, questions AS text FROM playbooks'],
    [
      'Required details',
      `SELECT 'Contacts at a certain stage' AS name, json_extract(value, '$.contact') AS text
       FROM workspace_meta WHERE key = 'entry_rules'`,
    ],
  ],
  company: [
    [
      'Required details',
      `SELECT 'Every company' AS name, json_extract(value, '$.company') AS text
       FROM workspace_meta WHERE key = 'entry_rules'`,
    ],
  ],
  deal: [
    ...EMAILS,
    ['Form', 'SELECT name, definition AS text FROM forms WHERE archived_at IS NULL'],
    [
      'Required details',
      `SELECT 'Deals moving to ' || s.name AS name, j.value AS text
       FROM workspace_meta m, json_each(m.value) j JOIN pipeline_stages s ON s.id = j.key
       WHERE m.key = 'stage_rules'`,
    ],
    ['Saved view', "SELECT name, settings AS text FROM saved_views WHERE screen = 'deals'"],
  ],
  task: [],
  activity: [],
  ticket: [
    ...EMAILS,
    ['Kind of ticket', 'SELECT name, fields AS text FROM ticket_types'],
    ['Plan rule', 'SELECT name, conditions AS text FROM ticket_plan_rules'],
  ],
  quote: [],
  invoice: [],
};

/** Everything that uses a field, in plain words, and how many records have it filled in. */
export function customFieldUses(ctx: Ctx, id: string): FieldUses {
  const def = getCustomField(ctx, id);
  // In a form or email "custom.x" is the contact's field and "deal.custom.x" the deal's.
  const named = new Set(['Form', ...EMAILS.map(([kind]) => kind)]);
  const inText = (kind: string) =>
    new RegExp(
      def.objectType !== 'contact' && named.has(kind)
        ? `\\b${def.objectType}\\.custom\\.${def.key}\\b`
        : `(?<![\\w.])custom\\.${def.key}\\b`,
    );
  const uses: FieldUse[] = PLACES[def.objectType].flatMap(([kind, sql]) =>
    (ctx.db.prepare(sql).all() as { name: string; text: string }[])
      .filter((r) => inText(kind).test(r.text))
      .map((r) => ({ kind, name: r.name })),
  );
  if (def.objectType === 'contact') {
    const names = liveDefinitions(ctx)
      .filter((w) => customFieldsUsed(w.definition).has(def.key))
      .map((w) => w.name);
    uses.push(...[...new Set(names)].map((name) => ({ kind: 'Automation', name })));
  }
  // shortcut: reports can't use custom fields yet, so any that names one counts for every kind of record.
  uses.push(
    ...(
      ctx.db.prepare('SELECT name, definition AS text FROM reports').all() as {
        name: string;
        text: string;
      }[]
    )
      .filter((r) => new RegExp(`\\bcustom\\.${def.key}\\b`).test(r.text))
      .map((r) => ({ kind: 'Report', name: r.name })),
  );
  for (const other of listCustomFields(ctx, def.objectType)) {
    if (other.formula !== null && parseFormula(other.formula).fields.includes(def.key)) {
      uses.push({ kind: 'Calculated field', name: other.label });
    }
  }
  const records = ctx.db
    .prepare(
      `SELECT count(*) FROM ${OBJECT_TABLES[def.objectType]} WHERE json_extract(custom, ?) IS NOT NULL`,
    )
    .pluck()
    .get(`$.${def.key}`) as number;
  return { uses, records };
}

const patchSchema = z
  .object({
    label: z.string().trim().min(1).max(100).optional(),
    options: z.array(z.string().trim().min(1).max(100)).min(1).max(500).optional(),
    required: z.boolean().optional(),
  })
  .strict();

/** Renames a field, changes its choices or whether it must be filled in. Its type stays. */
export function updateCustomField(
  ctx: Ctx,
  id: string,
  patch: z.input<typeof patchSchema>,
): CustomFieldDef {
  const v = parseInput(patchSchema, patch, 'field change');
  const def = getCustomField(ctx, id);
  if (v.options !== undefined) {
    if (def.type !== 'select') {
      throw new SamError('VALIDATION', 'Only a field with choices can have choices');
    }
    if (new Set(v.options).size !== v.options.length) {
      throw new SamError('VALIDATION', 'Each choice can be there only once');
    }
    const kept = new Set(v.options);
    for (const option of def.options.filter((o) => !kept.has(o))) {
      const count = ctx.db
        .prepare(
          `SELECT count(*) FROM ${OBJECT_TABLES[def.objectType]} WHERE json_extract(custom, ?) = ?`,
        )
        .pluck()
        .get(`$.${def.key}`, option) as number;
      if (count > 0) {
        throw new SamError(
          'CONFLICT',
          `“${option}” is still chosen on ${String(count)} ${count === 1 ? 'record' : 'records'}. Change those first.`,
        );
      }
    }
  }
  if (v.required === true && def.formula !== null) {
    throw new SamError('VALIDATION', 'A calculated field fills itself in, so it can’t be required');
  }
  ctx.db
    .prepare('UPDATE custom_field_defs SET label = ?, options = ?, required = ? WHERE id = ?')
    .run(
      v.label ?? def.label,
      JSON.stringify(v.options ?? def.options),
      (v.required ?? def.required) ? 1 : 0,
      id,
    );
  return getCustomField(ctx, id);
}

/** Deletes a field and what records have in it. Refused, with the list, while it is used. */
export function deleteCustomField(ctx: Ctx, id: string): { records: number } {
  const def = getCustomField(ctx, id);
  const { uses, records } = customFieldUses(ctx, id);
  if (uses.length > 0) {
    throw new SamError(
      'CONFLICT',
      `“${def.label}” is still used in ${uses.map((u) => `${u.kind.toLowerCase()} “${u.name}”`).join(', ')}. Take it out there first.`,
      { details: { uses } },
    );
  }
  const logged = def.objectType === 'activity';
  if (logged && records > 0) {
    throw new SamError(
      'CONFLICT',
      `“${def.label}” is filled in on calls or meetings already logged, and those can’t be changed any more. Rename it instead.`,
    );
  }
  ctx.db.transaction(() => {
    if (!logged)
      ctx.db
        .prepare(
          `UPDATE ${OBJECT_TABLES[def.objectType]} SET custom = json_remove(custom, ?)
         WHERE json_type(custom, ?) IS NOT NULL`,
        )
        .run(`$.${def.key}`, `$.${def.key}`);
    ctx.db.prepare('DELETE FROM custom_field_defs WHERE id = ?').run(id);
  })();
  return { records };
}

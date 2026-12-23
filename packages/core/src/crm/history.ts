import { z } from 'zod';
import { formatMoney } from '../revenue/money.js';
import { timestamp, type Ctx } from './context.js';
import { listCustomFields, type CustomValues } from './customFields.js';
import { DEFAULT_PAGE_SIZE, toPage, type Page } from './pagination.js';
import { parseInput } from './validation.js';

/**
 * Field history (like Salesforce field history and HubSpot property history): every change
 * to a contact, company or deal field, who made it and when. Each module's update paths call
 * `logChanges` with the record before and after, so no change path is missed.
 */
export const HISTORY_RECORDS = ['contact', 'company', 'deal'] as const;
export type HistoryRecord = (typeof HISTORY_RECORDS)[number];

interface Tracked {
  id: string;
  custom: CustomValues;
}

/** What changed between two versions of a record: the listed fields and every custom field. */
export function diffFields<T extends Tracked>(
  before: T,
  after: T,
  fields: readonly (keyof T & string)[],
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of fields) {
    if (before[field] !== after[field]) changes[field] = { from: before[field], to: after[field] };
  }
  const keys = new Set([...Object.keys(before.custom), ...Object.keys(after.custom)]);
  for (const key of keys) {
    if (before.custom[key] !== after.custom[key]) {
      changes[`custom.${key}`] = {
        from: before.custom[key] ?? null,
        to: after.custom[key] ?? null,
      };
    }
  }
  return changes;
}

/** The name to show for the AI that is making this change, or null when it isn't an AI. */
export function madeByAi(ctx: Ctx): string | null {
  const a = ctx.actor;
  return ctx.ai ?? (a?.kind === 'assistant' || a?.kind === 'mcp' ? (a.name ?? 'AI') : null);
}

/** `ctx` for making a change the AI worked out and a person said yes to. */
export function approvedAi(ctx: Ctx, ai = 'AI'): Ctx {
  const by = ctx.actor?.kind === 'user' ? ctx.actor.name : null;
  return { ...ctx, ai: by === null ? ai : `${ai} (approved by ${by})` };
}

/** Who to credit: the person, or the AI, an automation, an import or SAM itself. */
function changedBy(ctx: Ctx): { by: string; name: string | null } {
  const a = ctx.actor;
  if (ctx.importing === true) {
    return {
      by: 'import',
      name: a === undefined || a.name === null ? null : `Import by ${a.name}`,
    };
  }
  const ai = madeByAi(ctx);
  if (ai !== null) return { by: 'ai', name: ai };
  if (ctx.origin !== undefined || a?.kind === 'workflow') return { by: 'automation', name: null };
  if (a?.kind === 'user' && a.id !== null) return { by: a.id, name: a.name };
  return { by: 'system', name: a?.name ?? null };
}

/** Writes one history row per changed field and returns the changes. Creating is not a change. */
export function logChanges<T extends Tracked>(
  ctx: Ctx,
  type: HistoryRecord,
  before: T,
  after: T,
  fields: readonly (keyof T & string)[],
): Record<string, { from: unknown; to: unknown }> {
  const changes = diffFields(before, after, fields);
  const who = changedBy(ctx);
  const at = timestamp(ctx);
  const insert = ctx.db.prepare(
    `INSERT INTO record_changes (id, record_type, record_id, field, old_value, new_value,
       changed_by, changed_by_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const [field, c] of Object.entries(changes)) {
    insert.run(
      ctx.newId(),
      type,
      after.id,
      field,
      JSON.stringify(c.from ?? null),
      JSON.stringify(c.to ?? null),
      who.by,
      who.name,
      at,
    );
  }
  return changes;
}

/** Moves a merged record's history onto the record it was merged into. */
export function moveHistory(ctx: Ctx, type: HistoryRecord, fromId: string, toId: string): void {
  ctx.db
    .prepare('UPDATE record_changes SET record_id = ? WHERE record_type = ? AND record_id = ?')
    .run(toId, type, fromId);
}

/** Removes a record's history for good (used when a person is erased). */
export function eraseHistory(ctx: Ctx, type: HistoryRecord, id: string): void {
  ctx.db
    .prepare('DELETE FROM record_changes WHERE record_type = ? AND record_id = ?')
    .run(type, id);
}

export interface RecordChange {
  id: string;
  field: string;
  /** The field's name as people read it, e.g. "Owner". */
  label: string;
  /** The values as people read them (names, not ids); null when empty. */
  from: string | null;
  to: string | null;
  /** A user id, or 'ai', 'automation', 'import' or 'system'. */
  changedBy: string;
  /** Who to show: the person's name, or "AI", "Automation", "Import", "SAM". */
  changedByName: string;
  changedAt: string;
}

interface ChangeRow {
  id: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  changed_by: string;
  changed_by_name: string | null;
  user_name: string | null;
  changed_at: string;
}

const FIELD_LABELS: Record<string, string> = {
  email: 'Email',
  otherEmails: 'Other emails',
  firstName: 'First name',
  lastName: 'Last name',
  phone: 'Phone',
  companyId: 'Company',
  lifecycleStage: 'Stage',
  source: 'Source',
  ownerId: 'Owner',
  archivedAt: 'Archived',
  name: 'Name',
  domain: 'Website',
  industry: 'Industry',
  parentId: 'Parent company',
  country: 'Country',
  region: 'Region',
  postcode: 'Postcode',
  employees: 'People there',
  priceListId: 'Price list',
  amountCents: 'Amount',
  currency: 'Currency',
  contactId: 'Contact',
  closeDate: 'Close date',
  stageId: 'Stage',
  pipelineId: 'Pipeline',
  reason: 'Reason',
  competitor: 'Competitor',
  labels: 'Labels',
  place: 'Place on the map',
};

/** Who a change is put down to when no person made it. */
export const BY: Record<string, string> = {
  ai: 'AI',
  automation: 'Automation',
  import: 'Import',
  system: 'SAM',
};

/** Names for ids, looked up once per field kind. */
const LOOKUPS: Record<string, string> = {
  ownerId: 'SELECT name FROM users WHERE id = ?',
  companyId: 'SELECT name FROM companies WHERE id = ?',
  parentId: 'SELECT name FROM companies WHERE id = ?',
  priceListId: 'SELECT name FROM price_lists WHERE id = ?',
  contactId: `SELECT coalesce(nullif(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''),
    email, phone) AS name FROM contacts WHERE id = ?`,
  stageId: 'SELECT name FROM pipeline_stages WHERE id = ?',
  pipelineId: 'SELECT name FROM pipelines WHERE id = ?',
};

const listSchema = z
  .object({
    type: z.enum(HISTORY_RECORDS),
    id: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional(),
    /** The last id of the page before (older changes come next). */
    after: z.string().min(1).optional(),
  })
  .strict();
export type HistoryQuery = z.input<typeof listSchema>;

/** How one record's fields and their stored values read to people (names, not ids). */
export function fieldReader(
  ctx: Ctx,
  type: HistoryRecord,
  id: string,
): {
  label: (field: string) => string;
  show: (field: string, raw: string | null) => string | null;
} {
  const customs = new Map(listCustomFields(ctx, type).map((f) => [f.key, f.label]));
  const currency =
    type === 'deal'
      ? ((
          ctx.db.prepare('SELECT currency FROM deals WHERE id = ?').get(id) as
            { currency: string } | undefined
        )?.currency ?? 'USD')
      : 'USD';
  const show = (field: string, raw: string | null): string | null => {
    if (field === 'archivedAt') return raw === null || raw === 'null' ? 'No' : 'Yes';
    const value = raw === null ? null : (JSON.parse(raw) as unknown);
    if (value === null || value === undefined || value === '') return null;
    if (field === 'amountCents' && typeof value === 'number') return formatMoney(value, currency);
    if (field === 'lifecycleStage' && typeof value === 'string') return value.replace(/_/g, ' ');
    const sql = field.startsWith('link:') ? LOOKUPS.contactId : LOOKUPS[field];
    if (sql !== undefined && typeof value === 'string') {
      const row = ctx.db.prepare(sql).get(value) as { name: string | null } | undefined;
      return row?.name ?? '(removed)';
    }
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value)) return value.map(String).join(', ');
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  const label = (field: string) =>
    field.startsWith('custom.')
      ? (customs.get(field.slice(7)) ?? field.slice(7))
      : // A link to someone else, by the name it had (see contactLinks.ts).
        field.startsWith('link:')
        ? field.slice(5)
        : (FIELD_LABELS[field] ?? field);
  return { label, show };
}

/** A record's changes, newest first. */
export function recordHistory(ctx: Ctx, query: HistoryQuery): Page<RecordChange> {
  const v = parseInput(listSchema, query, 'history query');
  const limit = v.limit ?? DEFAULT_PAGE_SIZE;
  const rows = ctx.db
    .prepare(
      `SELECT r.*, u.name AS user_name FROM record_changes r LEFT JOIN users u ON u.id = r.changed_by
       WHERE r.record_type = ? AND r.record_id = ? AND (? IS NULL OR r.id < ?)
       ORDER BY r.id DESC LIMIT ?`,
    )
    .all(v.type, v.id, v.after ?? null, v.after ?? null, limit + 1) as ChangeRow[];
  const { label, show } = fieldReader(ctx, v.type, v.id);
  return toPage(rows, limit, (r) => ({
    id: r.id,
    field: r.field,
    label: label(r.field),
    from: show(r.field, r.old_value),
    to: show(r.field, r.new_value),
    changedBy: r.changed_by,
    changedByName: r.user_name ?? r.changed_by_name ?? BY[r.changed_by] ?? 'Someone',
    changedAt: r.changed_at,
  }));
}

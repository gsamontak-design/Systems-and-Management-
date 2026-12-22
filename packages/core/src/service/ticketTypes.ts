import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields, type CustomFieldDef, type CustomValues } from '../crm/customFields.js';
import { given, notFound, parseInput } from '../crm/validation.js';

/**
 * Kinds of ticket, such as "Repair" or "Refund", each asking for its own details. The details
 * are ordinary own fields for tickets (Fields screen). A field that no kind asks for is shown
 * on every ticket; what a kind must have is only asked for before the ticket is solved, so a
 * ticket can always be opened and worked on with what is known.
 */
export interface TicketType {
  id: string;
  name: string;
  /** Own ticket fields by key, in the order they are asked for. */
  fields: { key: string; required: boolean }[];
  /** How many tickets are of this kind. */
  tickets: number;
}

interface TypeRow {
  id: string;
  name: string;
  /** Stored as "custom.<key>", so "where is this field used" finds it. */
  fields: string;
  tickets: number;
}

const typeSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    fields: z
      .array(z.object({ key: z.string().min(1), required: z.boolean() }).strict())
      .max(100)
      .refine((f) => new Set(f.map((x) => x.key)).size === f.length, 'has a detail twice'),
  })
  .strict();
export type TicketTypeInput = z.input<typeof typeSchema>;

const SELECT = `SELECT y.*, (SELECT count(*) FROM tickets t WHERE t.type_id = y.id) AS tickets
  FROM ticket_types y`;

/** Fields the person asking may not see are left out: they are not in the list of fields. */
function fromRow(r: TypeRow, known: ReadonlySet<string>): TicketType {
  const fields = (JSON.parse(r.fields) as { field: string; required: boolean }[]).map((f) => ({
    key: f.field.slice('custom.'.length),
    required: f.required,
  }));
  return { ...r, fields: fields.filter((f) => known.has(f.key)) };
}

const knownKeys = (ctx: Ctx) => new Set(listCustomFields(ctx, 'ticket').map((f) => f.key));

export function listTicketTypes(ctx: Ctx): TicketType[] {
  const known = knownKeys(ctx);
  return (ctx.db.prepare(`${SELECT} ORDER BY y.name, y.id`).all() as TypeRow[]).map((r) =>
    fromRow(r, known),
  );
}

export function getTicketType(ctx: Ctx, id: string): TicketType {
  const row = ctx.db.prepare(`${SELECT} WHERE y.id = ?`).get(id) as TypeRow | undefined;
  if (row === undefined) throw notFound('Kind of ticket', id);
  return fromRow(row, knownKeys(ctx));
}

/** Makes a kind of ticket, or changes one. */
export function saveTicketType(ctx: Ctx, input: Partial<TicketTypeInput>, id?: string): TicketType {
  const before = id === undefined ? { name: '', fields: [] } : getTicketType(ctx, id);
  const v = parseInput(
    typeSchema,
    { name: before.name, fields: before.fields, ...given(input) },
    'kind of ticket',
  );
  const known = new Map(listCustomFields(ctx, 'ticket').map((f) => [f.key, f]));
  for (const f of v.fields) {
    const def = known.get(f.key);
    if (def === undefined) throw notFound('Field', f.key);
    if (f.required && def.formula !== null) {
      throw new SamError('VALIDATION', `“${def.label}” fills itself in, so it can't be asked for`);
    }
  }
  const taken = ctx.db
    .prepare('SELECT 1 FROM ticket_types WHERE name = ? AND id <> ?')
    .get(v.name, id ?? '');
  if (taken !== undefined) {
    throw new SamError('CONFLICT', `There is already a kind of ticket called “${v.name}”`);
  }
  const rowId = id ?? ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO ticket_types (id, name, fields, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, fields = excluded.fields`,
    )
    .run(
      rowId,
      v.name,
      JSON.stringify(v.fields.map((f) => ({ field: `custom.${f.key}`, required: f.required }))),
      timestamp(ctx),
    );
  return getTicketType(ctx, rowId);
}

/** Its tickets stay, with everything filled in on them, but have no kind any more. */
export function deleteTicketType(ctx: Ctx, id: string): void {
  const type = getTicketType(ctx, id);
  const rule = ctx.db
    .prepare(
      `SELECT r.name FROM ticket_plan_rules r, json_each(r.conditions) c
       WHERE json_extract(c.value, '$.fact') = 'type' AND json_extract(c.value, '$.value') = ?`,
    )
    .pluck()
    .get(id) as string | undefined;
  if (rule !== undefined) {
    throw new SamError(
      'CONFLICT',
      `The plan rule “${rule}” is about “${type.name}”. Change that rule first.`,
    );
  }
  ctx.db.prepare('DELETE FROM ticket_types WHERE id = ?').run(id);
}

/** The own fields to show on a ticket of this kind (null: no kind). */
export function fieldsForType(
  ctx: Ctx,
  typeId: string | null,
): (CustomFieldDef & { needed: boolean })[] {
  const types = listTicketTypes(ctx);
  const mine = types.find((t) => t.id === typeId)?.fields ?? [];
  const special = new Set(types.flatMap((t) => t.fields.map((f) => f.key)));
  const defs = listCustomFields(ctx, 'ticket');
  return [
    ...mine.flatMap((f) =>
      defs.filter((d) => d.key === f.key).map((d) => ({ ...d, needed: f.required })),
    ),
    ...defs.filter((d) => !special.has(d.key)).map((d) => ({ ...d, needed: false })),
  ];
}

const ticketRow = (ctx: Ctx, id: string) => {
  const row = ctx.db.prepare('SELECT type_id, custom FROM tickets WHERE id = ?').get(id) as
    { type_id: string | null; custom: string } | undefined;
  if (row === undefined) throw notFound('Ticket', id);
  return { typeId: row.type_id, custom: JSON.parse(row.custom) as CustomValues };
};

/** What a ticket's page shows: its fields, in order, and what is filled in. */
export function ticketFields(ctx: Ctx, ticketId: string) {
  const { typeId, custom } = ticketRow(ctx, ticketId);
  return { typeId, custom, fields: fieldsForType(ctx, typeId) };
}

/**
 * Before someone marks a ticket solved: everything its kind must have is there. Someone who
 * may not see a field is not stopped by it, as they could not fill it in.
 */
export function assertDetailsFilled(
  ctx: Ctx,
  ticketId: string,
  hiddenFields: readonly string[] = [],
): void {
  const { custom, fields } = ticketFields(ctx, ticketId);
  const missing = fields.filter(
    (f) =>
      f.needed &&
      !hiddenFields.includes(`ticket.custom.${f.key}`) &&
      (custom[f.key] === undefined || custom[f.key] === ''),
  );
  if (missing.length > 0) {
    throw new SamError(
      'CONFLICT',
      `Before this is solved, fill in: ${missing.map((f) => f.label).join(', ')}`,
    );
  }
}

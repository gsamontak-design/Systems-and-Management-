import { z } from 'zod';
import { adaptTicketPlan } from '../service/ticketPlans.js';
import { ticketFields } from '../service/ticketTypes.js';
import { timestamp, type Ctx } from './context.js';
import { applyCustomValues, OBJECT_TABLES, type CustomValues } from './customFields.js';
import { notFound, parseInput } from './validation.js';

/** Own fields on tickets, quotes and invoices, read and saved apart from the record itself. */
export const OWN_FIELD_RECORDS = ['ticket', 'quote', 'invoice'] as const;
const typeSchema = z.enum(OWN_FIELD_RECORDS);
export type OwnFieldRecord = z.infer<typeof typeSchema>;
const NAMES = { ticket: 'Ticket', quote: 'Quote', invoice: 'Invoice' };

export function getOwnFields(ctx: Ctx, type: OwnFieldRecord, id: string): CustomValues {
  const t = parseInput(typeSchema, type, 'kind of record');
  const custom = ctx.db
    .prepare(`SELECT custom FROM ${OBJECT_TABLES[t]} WHERE id = ?`)
    .pluck()
    .get(id) as string | undefined;
  if (custom === undefined) throw notFound(NAMES[t], id);
  return JSON.parse(custom) as CustomValues;
}

/** Only the business's own notes on the record change, never what an issued invoice says. */
export function saveOwnFields(
  ctx: Ctx,
  type: OwnFieldRecord,
  id: string,
  changes: Record<string, unknown>,
): CustomValues {
  const before = getOwnFields(ctx, type, id);
  const asked = type === 'ticket' ? ticketFields(ctx, id).fields : null;
  const next = applyCustomValues(ctx, type, before, changes, null, asked);
  ctx.db
    .prepare(`UPDATE ${OBJECT_TABLES[type]} SET custom = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(next), timestamp(ctx), id);
  if (type === 'ticket') adaptTicketPlan(ctx, id);
  return next;
}

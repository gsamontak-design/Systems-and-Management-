import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { createInvoice, type Invoice } from '../revenue/invoices.js';
import { linesInput } from '../revenue/lines.js';
import { changeableJob, getFieldJob, type FieldJob } from './fieldJobs.js';

/** What a visit needed (parts, products, time), its checklist, and the invoice made from it. */

const jobLines = z.array(linesInput.element).max(200);

/** Saves what the visit cost the customer. Prices left out follow their price list. */
export function setJobLines(ctx: Ctx, jobId: string, lines: unknown): FieldJob {
  const v = parseInput(jobLines, lines, 'products and time');
  const j = getFieldJob(ctx, jobId);
  if (j.invoiceId !== null) {
    throw new SamError('CONFLICT', 'There is an invoice for this visit already. Change it there.');
  }
  ctx.db
    .prepare('UPDATE field_jobs SET lines = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(v), timestamp(ctx), jobId);
  return getFieldJob(ctx, jobId);
}

/** Makes the draft invoice for a finished visit, once. Issuing it takes the parts out of stock. */
export function invoiceFromJob(ctx: Ctx, jobId: string): Invoice {
  const j = getFieldJob(ctx, jobId);
  if (j.invoiceId !== null) {
    throw new SamError('CONFLICT', 'There is an invoice for this visit already');
  }
  if (j.status !== 'done') throw new SamError('CONFLICT', 'Finish the visit first');
  if (j.lines.length === 0) {
    throw new SamError('VALIDATION', 'Add the products and time of this visit first');
  }
  return ctx.db.transaction(() => {
    const invoice = createInvoice(ctx, {
      contactId: j.contactId,
      companyId: j.companyId,
      notes: `${j.title}, ${j.day}`,
      lines: j.lines,
    });
    ctx.db
      .prepare('UPDATE field_jobs SET invoice_id = ?, updated_at = ? WHERE id = ?')
      .run(invoice.id, timestamp(ctx), jobId);
    return invoice;
  })();
}

/** The visit an invoice was made from, if any. */
export function jobOfInvoice(ctx: Ctx, invoiceId: string): { id: string; title: string } | null {
  return (
    (ctx.db.prepare('SELECT id, title FROM field_jobs WHERE invoice_id = ?').get(invoiceId) as
      { id: string; title: string } | undefined) ?? null
  );
}

// ---------------------------------------------------------------- Checklists

const itemSchema = z
  .object({
    text: z.string().trim().min(1).max(200),
    /** A tick is always needed; a photo or something read off (a pressure, a meter) as well. */
    needs: z.enum(['tick', 'photo', 'reading']).default('tick'),
    required: z.boolean().default(true),
  })
  .strict();
const checklistSchema = z
  .object({ name: z.string().trim().min(1).max(100), items: z.array(itemSchema).min(1).max(100) })
  .strict();
export type ChecklistInput = z.input<typeof checklistSchema>;
export interface VisitChecklist {
  id: string;
  name: string;
  items: z.output<typeof itemSchema>[];
}
export type VisitCheck = z.output<typeof itemSchema> & { done: boolean; reading: string | null };

interface ChecklistRow {
  id: string;
  name: string;
  items: string;
}
const fromRow = (r: ChecklistRow): VisitChecklist => ({
  ...r,
  items: JSON.parse(r.items) as VisitChecklist['items'],
});
export const listVisitChecklists = (ctx: Ctx): VisitChecklist[] =>
  (
    ctx.db
      .prepare('SELECT id, name, items FROM visit_checklists ORDER BY name')
      .all() as ChecklistRow[]
  ).map(fromRow);

function getVisitChecklist(ctx: Ctx, id: string): VisitChecklist {
  const row = ctx.db
    .prepare('SELECT id, name, items FROM visit_checklists WHERE id = ?')
    .get(id) as ChecklistRow | undefined;
  if (row === undefined) throw notFound('Checklist', id);
  return fromRow(row);
}

export function saveVisitChecklist(ctx: Ctx, input: ChecklistInput, id?: string): VisitChecklist {
  const v = parseInput(checklistSchema, input, 'checklist');
  if (id !== undefined) getVisitChecklist(ctx, id);
  const same = listVisitChecklists(ctx).find(
    (c) => c.id !== id && c.name.toLowerCase() === v.name.toLowerCase(),
  );
  if (same !== undefined)
    throw new SamError('CONFLICT', `There is a checklist “${v.name}” already`);
  const listId = id ?? ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO visit_checklists (id, name, items, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, items = excluded.items`,
    )
    .run(listId, v.name, JSON.stringify(v.items), timestamp(ctx));
  return getVisitChecklist(ctx, listId);
}

/** Visits keep the items they were given. */
export function deleteVisitChecklist(ctx: Ctx, id: string): void {
  getVisitChecklist(ctx, id);
  ctx.db.prepare('DELETE FROM visit_checklists WHERE id = ?').run(id);
}

const saveChecks = (ctx: Ctx, jobId: string, checks: VisitCheck[]): FieldJob => {
  ctx.db
    .prepare('UPDATE field_jobs SET checks = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(checks), timestamp(ctx), jobId);
  return getFieldJob(ctx, jobId);
};

/** Puts a checklist on a visit, instead of the one it had; null takes it off. */
export function useChecklist(ctx: Ctx, jobId: string, checklistId: string | null): FieldJob {
  changeableJob(ctx, jobId);
  const items = checklistId === null ? [] : getVisitChecklist(ctx, checklistId).items;
  return saveChecks(
    ctx,
    jobId,
    items.map((i) => ({ ...i, done: false, reading: null })),
  );
}

const tickSchema = z
  .object({
    index: z.number().int().min(0),
    done: z.boolean(),
    reading: z.string().trim().max(200).nullish(),
  })
  .strict();

export function tickCheck(ctx: Ctx, jobId: string, input: z.input<typeof tickSchema>): FieldJob {
  const v = parseInput(tickSchema, input, 'checklist item');
  const j = changeableJob(ctx, jobId);
  const item = j.checks[v.index];
  if (item === undefined) throw notFound('Checklist item', String(v.index + 1));
  const reading = v.reading == null || v.reading === '' ? null : v.reading;
  if (v.done && item.needs === 'reading' && reading === null) {
    throw new SamError('VALIDATION', `Type what you read off for “${item.text}”`);
  }
  if (v.done && item.needs === 'photo') {
    const before = j.checks.filter((c, i) => i !== v.index && c.needs === 'photo' && c.done);
    if (j.photos.length <= before.length) {
      throw new SamError('VALIDATION', `Add a photo to the visit for “${item.text}” first`);
    }
  }
  return saveChecks(
    ctx,
    jobId,
    j.checks.map((c, i) => (i === v.index ? { ...c, done: v.done, reading } : c)),
  );
}

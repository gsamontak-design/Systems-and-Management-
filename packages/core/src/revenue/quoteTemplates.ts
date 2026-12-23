import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { typedLine, type quoteLinesInput } from './lines.js';
import { getProduct } from './products.js';
import { createQuote, getQuote, type Quote } from './quotes.js';

/**
 * Quote templates: a quote kept to start new ones from. A product at its usual price follows the
 * product's price from then on; a price that was typed is kept.
 */
type Line = z.output<typeof quoteLinesInput>[number];

export interface QuoteTemplate {
  id: string;
  name: string;
  title: string;
  currency: string;
  validDays: number;
  notes: string | null;
  lines: Line[];
  createdAt: string;
}

interface Row {
  id: string;
  name: string;
  title: string;
  currency: string;
  valid_days: number;
  notes: string | null;
  lines: string;
  created_at: string;
}

const fromRow = (r: Row): QuoteTemplate => ({
  id: r.id,
  name: r.name,
  title: r.title,
  currency: r.currency,
  validDays: r.valid_days,
  notes: r.notes,
  lines: JSON.parse(r.lines) as Line[],
  createdAt: r.created_at,
});

export function listQuoteTemplates(ctx: Ctx): QuoteTemplate[] {
  return (
    ctx.db.prepare('SELECT * FROM quote_templates ORDER BY name COLLATE NOCASE').all() as Row[]
  ).map(fromRow);
}

export function getQuoteTemplate(ctx: Ctx, id: string): QuoteTemplate {
  const row = ctx.db.prepare('SELECT * FROM quote_templates WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Quote template', id);
  return fromRow(row);
}

const nameInput = z.string().trim().min(1).max(100);

/** Keeps a quote's title, lines, notes and days to answer as a template, without its customer. */
export function saveQuoteAsTemplate(ctx: Ctx, quoteId: string, name: string): QuoteTemplate {
  const label = parseInput(nameInput, name, 'template name');
  const q = getQuote(ctx, quoteId);
  if (ctx.db.prepare('SELECT 1 FROM quote_templates WHERE name = ?').get(label) !== undefined) {
    throw new SamError('CONFLICT', `There is already a template called "${label}"`);
  }
  const lines = q.lines.map((l) => {
    const typed: Line = typedLine(l);
    if (l.productId === null) return typed;
    const p = getProduct(ctx, l.productId);
    if (p.currency === q.currency && p.unitPriceCents === l.unitPriceCents) delete typed.unitPrice;
    return typed;
  });
  const days =
    q.validUntil === null
      ? 0
      : Math.round((Date.parse(q.validUntil) - Date.parse(q.createdAt.slice(0, 10))) / 86_400_000);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO quote_templates (id, name, title, currency, valid_days, notes, lines, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      label,
      q.title,
      q.currency,
      Math.min(Math.max(days, 0), 365),
      q.notes,
      JSON.stringify(lines),
      now,
      now,
    );
  return getQuoteTemplate(ctx, id);
}

export function deleteQuoteTemplate(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM quote_templates WHERE id = ?').run(getQuoteTemplate(ctx, id).id);
}

/** Starts a draft quote from a template, for this customer. */
export function quoteFromTemplate(
  ctx: Ctx,
  id: string,
  to: { contactId?: string; dealId?: string; title?: string } = {},
): Quote {
  const t = getQuoteTemplate(ctx, id);
  return createQuote(ctx, {
    title: to.title ?? t.title,
    ...(to.contactId === undefined ? {} : { contactId: to.contactId }),
    ...(to.dealId === undefined ? {} : { dealId: to.dealId }),
    currency: t.currency,
    validDays: t.validDays,
    notes: t.notes,
    lines: t.lines,
  });
}

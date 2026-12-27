import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { SamError, isSamError } from '../errors.js';
import { createTask } from '../crm/activities.js';
import { createQuote } from '../revenue/quotes.js';

/**
 * An instant price: a form adds up its answers and tells the visitor a range, as an estimate.
 * The entry also makes a draft quote, which nobody sees until a person sends it.
 * The relay shows the range at once with the same sum (relay/src/formPrice.ts).
 */
export const formPriceSchema = z
  .object({
    /** What every job costs at least to start. */
    start: z.number().min(0).max(1_000_000),
    /** How far the price may be off, up and down. */
    spreadPercent: z.number().int().min(0).max(50),
    parts: z
      .array(
        z
          .object({
            field: z.string(),
            /** The answer it counts for; null for a number question: the amount is for each one. */
            is: z.string().min(1).max(100).nullable(),
            amount: z.number().min(-1_000_000).max(1_000_000),
          })
          .strict(),
      )
      .max(200),
    /** The booking page to offer next. */
    bookingSlug: z.string().max(100).nullable(),
  })
  .strict();
export type FormPrice = z.infer<typeof formPriceSchema>;

interface Question {
  key: string;
  type: string;
  label: string;
  options?: string[] | undefined;
}

export function checkFormPrice(
  ctx: Ctx,
  price: FormPrice | null | undefined,
  fields: Question[],
): string[] {
  if (price == null) return [];
  const problems = price.parts.flatMap((p) => {
    const f = fields.find((x) => x.key === p.field);
    const answers = f?.type === 'checkbox' ? ['yes'] : (f?.options ?? []);
    return f !== undefined && (p.is === null ? f.type === 'number' : answers.includes(p.is))
      ? []
      : [`the price counts an answer that is not in the form: “${p.is ?? p.field}”`];
  });
  const known =
    price.bookingSlug === null ||
    ctx.db.prepare('SELECT 1 FROM booking_pages WHERE slug = ?').get(price.bookingSlug) !==
      undefined;
  return known ? problems : [...problems, 'the booking page for the price is gone'];
}

/** The price of these answers, in whole units of money. Twin: relay/src/formPrice.ts. */
export function priceOfAnswers(
  price: Pick<FormPrice, 'start' | 'spreadPercent' | 'parts'>,
  answerOf: (key: string) => string,
): { low: number; high: number; middle: number } {
  let sum = price.start;
  for (const p of price.parts) {
    const answer = answerOf(p.field).trim();
    if (p.is === null) {
      const n = Number(answer);
      if (Number.isFinite(n) && n > 0) sum += n * p.amount;
    } else if (answer.split('\n').some((a) => a.trim() === p.is)) sum += p.amount;
  }
  const middle = Math.max(0, sum);
  const off = (middle * price.spreadPercent) / 100;
  return { low: Math.round(middle - off), high: Math.round(middle + off), middle };
}

/** The draft quote that goes with an entry. A person checks it before anyone gets it. */
export function quoteFromForm(
  ctx: Ctx,
  form: { name: string; fields: Question[]; price: FormPrice },
  contactId: string,
  answerOf: (key: string) => string,
): string | null {
  const { low, high, middle } = priceOfAnswers(form.price, answerOf);
  const said = form.price.parts
    .map((p) => p.field)
    .filter((key, i, all) => all.indexOf(key) === i && answerOf(key).trim() !== '')
    .map((key) => {
      const label = form.fields.find((f) => f.key === key)?.label ?? key;
      return `${label}: ${answerOf(key).trim().split('\n').join(', ')}`;
    });
  try {
    return createQuote(ctx, {
      title: form.name,
      contactId,
      notes: `Estimate shown on the website: ${String(low)} to ${String(high)}.`,
      lines: [
        {
          name: form.name.slice(0, 200),
          ...(said.length === 0 ? {} : { description: said.join('\n').slice(0, 1000) }),
          quantity: 1,
          unitPrice: Math.round(middle * 100) / 100,
        },
      ],
    }).id;
  } catch (error) {
    // The entry is saved either way.
    if (!isSamError(error)) throw error;
    createTask(ctx, {
      title: `Make the quote for the form “${form.name}”`.slice(0, 200),
      details: `SAM could not make it: ${error instanceof SamError ? error.message : ''}`,
      contactId,
    });
    return null;
  }
}

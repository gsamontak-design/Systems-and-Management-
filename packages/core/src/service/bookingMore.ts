import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { moneyInput, toCents } from '../revenue/money.js';

/**
 * What a booking page does besides taking a time: services to add, a waiting list, a paper to
 * sign before the visit, and a fee for not showing up. Only touches the database, so booking.ts
 * can use it.
 */
export interface AddOn {
  name: string;
  minutes: number;
  /** What it adds to the price, shown to the customer; 0 shows none. */
  price: number;
}
export interface BookingMore {
  addOns: AddOn[];
  /** Customers can ask for a day that is full, and are booked when a time comes free. */
  waiting: boolean;
  /** The written contract (a waiver, say) a customer signs before the visit. */
  templateId: string | null;
  noShowCents: number | null;
  /** Until this many hours before, cancelling costs nothing. */
  freeCancelHours: number;
}

/** Added minutes are published in steps of this many, so the relay needs few numbers. */
export const ADD_STEP = 15;
const MAX_ADDED = 360;

const schema = z
  .object({
    addOns: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(60),
            minutes: z.number().int().min(0).max(240),
            price: moneyInput,
          })
          .strict(),
      )
      .max(10),
    waiting: z.boolean(),
    templateId: z.string().min(1).nullable(),
    noShowFee: moneyInput.nullable(),
    freeCancelHours: z.number().int().min(0).max(336),
  })
  .strict();
export type BookingMoreInput = z.input<typeof schema>;

export function getBookingMore(ctx: Ctx, pageId: string | null): BookingMore {
  const r = ctx.db
    .prepare(
      `SELECT add_ons AS addOns, waiting, template_id AS templateId, no_show_cents AS noShowCents,
         free_cancel_hours AS freeCancelHours FROM booking_more WHERE page_id = ?`,
    )
    .get(pageId) as (Omit<BookingMore, 'addOns' | 'waiting'> & Record<string, unknown>) | undefined;
  return r === undefined
    ? { addOns: [], waiting: false, templateId: null, noShowCents: null, freeCancelHours: 24 }
    : { ...r, addOns: JSON.parse(String(r.addOns)) as AddOn[], waiting: r.waiting === 1 };
}

export function saveBookingMore(ctx: Ctx, pageId: string, input: BookingMoreInput): BookingMore {
  const v = parseInput(schema, input, 'booking page');
  const page = ctx.db.prepare('SELECT capacity FROM booking_pages WHERE id = ?').get(pageId) as
    { capacity: number } | undefined;
  if (page === undefined) throw notFound('Booking page', pageId);
  const names = new Set(v.addOns.map((a) => a.name.toLowerCase()));
  if (names.size < v.addOns.length) {
    throw new SamError('VALIDATION', 'Two services to add have the same name');
  }
  if (v.addOns.length > 0 && page.capacity > 1) {
    throw new SamError('VALIDATION', 'A class has one length, so nothing can be added to it');
  }
  if (v.addOns.reduce((sum, a) => sum + a.minutes, 0) > MAX_ADDED) {
    throw new SamError('VALIDATION', 'Everything added together may take 6 hours at most');
  }
  if (
    v.templateId !== null &&
    ctx.db.prepare('SELECT 1 FROM contract_templates WHERE id = ?').get(v.templateId) === undefined
  ) {
    throw notFound('Contract template', v.templateId);
  }
  const fee = v.noShowFee === null || v.noShowFee === 0 ? null : toCents(v.noShowFee);
  ctx.db
    .prepare(
      `INSERT OR REPLACE INTO booking_more (page_id, add_ons, waiting, template_id, no_show_cents, free_cancel_hours)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(pageId, JSON.stringify(v.addOns), v.waiting ? 1 : 0, v.templateId, fee, v.freeCancelHours);
  return getBookingMore(ctx, pageId);
}

/** The services chosen, by name. Unknown ones are refused, or left out when it can't be undone. */
export function chosenAddOns(more: BookingMore, names: string[], strict: boolean): AddOn[] {
  const chosen = more.addOns.filter((a) => names.includes(a.name));
  if (strict && chosen.length < new Set(names).size) {
    throw new SamError('VALIDATION', 'One of the chosen services is not offered any more');
  }
  return chosen;
}
export const addedMinutes = (chosen: AddOn[]): number =>
  chosen.reduce((sum, a) => sum + a.minutes, 0);

/** Every length the services can add up to, rounded up to a step, shortest first. */
export function addedLengths(addOns: AddOn[]): number[] {
  let sums = new Set([0]);
  for (const a of addOns) sums = new Set([...sums, ...[...sums].map((s) => s + a.minutes)]);
  return [...new Set([...sums].map((s) => Math.ceil(s / ADD_STEP) * ADD_STEP))]
    .filter((s) => s > 0)
    .sort((a, b) => a - b);
}

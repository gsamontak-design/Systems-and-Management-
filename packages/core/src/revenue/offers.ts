import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessToday, formatDate, sendDocumentEmail } from './documents.js';
import { createInvoice, issueInvoice, recordPayment } from './invoices.js';
import { defaultCurrency, moneyInput, toCents } from './money.js';
import { addUse, listPrepaid, periodOf, type Prepaid } from './prepaid.js';
import {
  cancelRecurringInvoice,
  createRecurringInvoice,
  pauseRecurringInvoice,
  resumeRecurringInvoice,
} from './recurring.js';

/**
 * What customers pay for ahead: a pack of visits, a membership with visits every month, or a
 * gift card at a set price. Money goes through ordinary invoices and repeat invoices.
 */
export interface Offer {
  id: string;
  kind: 'pack' | 'membership' | 'gift';
  name: string;
  priceCents: number;
  currency: string;
  /** Visits in it; for a membership, in each period. */
  visits: number;
  unit: 'week' | 'month' | 'year' | null;
  /** A pack or gift card works this many days; null for ever. */
  validDays: number | null;
  /** The booking pages it pays for; empty for every page. */
  pageIds: string[];
  /** Members get the prices of this list. */
  priceListId: string | null;
  /** The form it is sold with online. */
  formId: string | null;
  active: boolean;
}

const schema = z
  .object({
    kind: z.enum(['pack', 'membership', 'gift']),
    name: z.string().trim().min(1).max(100),
    price: moneyInput.refine((n) => n > 0, 'must be more than 0'),
    visits: z.number().int().min(0).max(1000).optional(),
    unit: z.enum(['week', 'month', 'year']).nullable().optional(),
    validDays: z.number().int().min(1).max(3650).nullable().optional(),
    pageIds: z.array(z.string().min(1)).max(50).optional(),
    priceListId: z.string().min(1).nullable().optional(),
    active: z.boolean().optional(),
  })
  .strict();
export type OfferInput = z.input<typeof schema>;

const OFFER = `SELECT id, kind, name, price_cents AS priceCents, currency, visits, unit, valid_days AS validDays,
  page_ids AS pageIds, price_list_id AS priceListId, form_id AS formId, active FROM offers`;
const fromRow = (r: unknown): Offer => {
  const o = r as Omit<Offer, 'pageIds' | 'active'> & { pageIds: string; active: number };
  return { ...o, pageIds: JSON.parse(o.pageIds) as string[], active: o.active === 1 };
};

export const listOffers = (ctx: Ctx): Offer[] =>
  ctx.db.prepare(`${OFFER} ORDER BY active DESC, kind, name`).all().map(fromRow);
export function getOffer(ctx: Ctx, id: string): Offer {
  const row = ctx.db.prepare(`${OFFER} WHERE id = ?`).get(id);
  if (row === undefined) throw notFound('Offer', id);
  return fromRow(row);
}

/** Makes an offer, or changes one. What customers already bought stays as it was. */
export function saveOffer(ctx: Ctx, input: OfferInput, id?: string): Offer {
  const v = parseInput(schema, input, 'offer');
  const had = id === undefined ? null : getOffer(ctx, id);
  if (had !== null && had.kind !== v.kind) {
    throw new SamError('VALIDATION', 'The kind of an offer can not change. Make a new one.');
  }
  if (v.kind === 'pack' && (v.visits ?? 0) < 1) {
    throw new SamError('VALIDATION', 'Say how many visits are in the pack');
  }
  if (v.kind === 'membership' && v.unit == null) {
    throw new SamError('VALIDATION', 'Say how often a member pays');
  }
  const saved = id ?? ctx.newId();
  const row = [
    v.name,
    toCents(v.price),
    had?.currency ?? defaultCurrency(ctx),
    v.kind === 'gift' ? 0 : (v.visits ?? 0),
    v.kind === 'membership' ? v.unit : null,
    v.kind === 'membership' ? null : (v.validDays ?? null),
    JSON.stringify(v.pageIds ?? []),
    v.kind === 'membership' ? (v.priceListId ?? null) : null,
    v.active === false ? 0 : 1,
  ];
  if (had === null) {
    ctx.db
      .prepare(
        `INSERT INTO offers (name, price_cents, currency, visits, unit, valid_days, page_ids, price_list_id, active,
           id, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...row, saved, v.kind, timestamp(ctx));
  } else {
    ctx.db
      .prepare(
        `UPDATE offers SET name = ?, price_cents = ?, currency = ?, visits = ?, unit = ?, valid_days = ?,
           page_ids = ?, price_list_id = ?, active = ? WHERE id = ?`,
      )
      .run(...row, saved);
  }
  return getOffer(ctx, saved);
}

const sellSchema = z
  .object({
    offerId: z.string().min(1),
    contactId: z.string().min(1),
    /** Paid on the spot, and how; left out, the invoice is still to pay. */
    paidBy: z.enum(['cash', 'card', 'bank_transfer', 'other']).optional(),
  })
  .strict();

const saleOf = (ctx: Ctx, contactId: string, id: string) =>
  listPrepaid(ctx, contactId, businessToday(ctx)).find((p) => p.saleId === id) as Prepaid;

/** A person sells a pack or a membership. Gift cards are sold in giftCards.ts. */
export function sellOffer(ctx: Ctx, input: z.input<typeof sellSchema>): Prepaid {
  const v = parseInput(sellSchema, input, 'sale');
  const o = getOffer(ctx, v.offerId);
  if (!o.active) throw new SamError('CONFLICT', `“${o.name}” is not sold any more`);
  if (o.kind === 'gift') throw new SamError('VALIDATION', 'Sell gift cards on their own tab');
  return ctx.db.transaction(() => {
    const line = [{ name: o.name, quantity: 1, unitPrice: o.priceCents / 100 }];
    const paid = (invoiceId: string) => {
      if (v.paidBy !== undefined) {
        recordPayment(ctx, invoiceId, { amount: o.priceCents / 100, method: v.paidBy });
      }
    };
    const invoice = () => {
      const made = createInvoice(ctx, {
        contactId: v.contactId,
        currency: o.currency,
        lines: line,
      });
      const inv = issueInvoice(ctx, made.id);
      paid(inv.id);
      return inv.id;
    };
    // A member who pays on the spot has their first period; the repeat invoice does the next.
    const first = o.kind === 'pack' || v.paidBy !== undefined ? invoice() : null;
    return addSale(ctx, o, v.contactId, first, null);
  })();
}

/** Writes a sale down. With `invoiceId`, the first period of a membership is on that invoice. */
export function addSale(
  ctx: Ctx,
  o: Offer,
  contactId: string,
  invoiceId: string | null,
  sourceRef: string | null,
): Prepaid {
  const today = businessToday(ctx);
  const recurring =
    o.kind !== 'membership'
      ? null
      : createRecurringInvoice(ctx, {
          contactId,
          name: o.name,
          currency: o.currency,
          lines: [{ name: o.name, quantity: 1, unitPrice: o.priceCents / 100 }],
          unit: o.unit ?? 'month',
          startDate: invoiceId === null ? today : periodOf(today, o.unit, today)[1],
        });
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO offer_sales (id, offer_id, contact_id, visits, invoice_id, recurring_id, starts_on, ends_on,
         source_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      o.id,
      contactId,
      o.visits,
      invoiceId,
      recurring?.id ?? null,
      today,
      o.validDays === null ? null : addDays(today, o.validDays),
      sourceRef,
      timestamp(ctx),
    );
  recordEvent(ctx, {
    type: 'offer.bought',
    contactId,
    source: 'system',
    properties: { saleId: id, name: o.name, kind: o.kind, visits: o.visits },
  });
  return saleOf(ctx, contactId, id);
}

/** One sale of a contact, however old. */
export function getSale(ctx: Ctx, id: string): Prepaid & { contactId: string } {
  const contactId = ctx.db
    .prepare('SELECT contact_id FROM offer_sales WHERE id = ?')
    .pluck()
    .get(id) as string | undefined;
  if (contactId === undefined) throw notFound('Pack or membership', id);
  return { ...saleOf(ctx, contactId, id), contactId };
}

/** Takes one visit off by hand (someone who walked in), or gives the last such one back. */
export function changeVisits(ctx: Ctx, saleId: string, by: 1 | -1, note?: string): Prepaid {
  const s = getSale(ctx, saleId);
  const o = getOffer(ctx, s.offerId);
  const period = periodOf(s.startsOn, o.unit, businessToday(ctx))[0];
  if (by === -1) {
    const last = ctx.db
      .prepare(
        `SELECT id FROM offer_uses WHERE sale_id = ? AND period = ? AND booking_id IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .pluck()
      .get(saleId, period);
    if (last === undefined) {
      throw new SamError('CONFLICT', 'Nothing was taken off by hand. Cancel the booking instead.');
    }
    ctx.db.prepare('DELETE FROM offer_uses WHERE id = ?').run(last);
  } else {
    if (s.status !== 'active') throw new SamError('CONFLICT', `This one is ${s.status}`);
    if (s.left === 0) throw new SamError('CONFLICT', 'No visits are left');
    addUse(ctx, saleId, period, null, note?.trim().slice(0, 200) ?? null);
  }
  return getSale(ctx, saleId);
}

/** Pauses a membership, goes on with it, or stops it at the end of what was paid. */
export function changeMembership(
  ctx: Ctx,
  saleId: string,
  what: 'pause' | 'resume' | 'stop',
): Prepaid {
  const s = getSale(ctx, saleId);
  if (s.recurringId === null) throw new SamError('VALIDATION', 'Only memberships can change');
  const recurringId = s.recurringId;
  ctx.db.transaction(() => {
    if (what === 'pause') pauseRecurringInvoice(ctx, recurringId);
    else if (what === 'resume') resumeRecurringInvoice(ctx, recurringId);
    else {
      cancelRecurringInvoice(ctx, recurringId);
      ctx.db
        .prepare('UPDATE offer_sales SET ends_on = ? WHERE id = ?')
        .run(addDays(s.renewsOn ?? businessToday(ctx), -1), saleId);
    }
  })();
  return getSale(ctx, saleId);
}

/** Tells customers once when one visit is left on a pack, or when it ends within two weeks. */
export async function remindPacks(ctx: Ctx, transport: EmailTransport): Promise<number> {
  const today = businessToday(ctx);
  const open = ctx.db
    .prepare('SELECT id FROM offer_sales WHERE reminded_at IS NULL AND recurring_id IS NULL')
    .pluck()
    .all() as string[];
  let sent = 0;
  const wanted = new Set(open);
  for (const p of listPrepaid(ctx, null, today)) {
    if (!wanted.has(p.saleId) || p.kind !== 'pack' || p.status !== 'active' || p.left === 0) {
      continue;
    }
    const ending = p.endsOn !== null && p.endsOn <= addDays(today, 14);
    if (!ending && !(p.left === 1 && p.visits > 1)) continue;
    if (getContact(ctx, p.contactId).email === null) continue;
    ctx.db
      .prepare('UPDATE offer_sales SET reminded_at = ? WHERE id = ?')
      .run(timestamp(ctx), p.saleId);
    const left = p.left === 1 ? 'one visit' : `${String(p.left)} visits`;
    await sendDocumentEmail(ctx, transport, {
      contactId: p.contactId,
      subject: `You have ${left} left on ${p.name}`,
      intro: [
        `You have ${left} left on your ${p.name}.` +
          (p.endsOn === null ? '' : ` Use them until ${formatDate(p.endsOn)}.`),
      ],
      table: { text: '', html: '' },
      outro: ['Would you like to book, or buy the next one? Just reply to this email.'],
    })
      .then(() => sent++)
      .catch(() => undefined); // An address that bounces must not stop the others.
  }
  return sent;
}

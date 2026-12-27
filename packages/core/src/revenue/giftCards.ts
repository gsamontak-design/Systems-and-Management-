import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { addDays, businessToday, formatDate, needSettings } from './documents.js';
import { getInvoice, recordPayment, type Invoice } from './invoices.js';
import { defaultCurrency, formatMoney, moneyInput, toCents } from './money.js';

/**
 * Gift cards: a code worth an amount, used on invoices, also in parts. Selling one is not income
 * yet: the money is owed until the card is used, so it makes no invoice of its own.
 */
export interface GiftCard {
  id: string;
  code: string;
  cents: number;
  leftCents: number;
  currency: string;
  contactId: string | null;
  toName: string | null;
  toEmail: string | null;
  message: string | null;
  sendOn: string;
  sentAt: string | null;
  endsOn: string | null;
  stoppedAt: string | null;
  createdAt: string;
}
const CARD = `SELECT id, code, cents, cents - (SELECT coalesce(sum(u.cents), 0) FROM gift_card_uses u WHERE u.card_id = g.id) AS leftCents,
  currency, contact_id AS contactId, to_name AS toName, to_email AS toEmail, message, send_on AS sendOn,
  sent_at AS sentAt, ends_on AS endsOn, stopped_at AS stoppedAt, created_at AS createdAt FROM gift_cards g`;

/** Without letters and digits that look alike. */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () =>
  Array.from({ length: 3 }, () =>
    Array.from({ length: 4 }, () => LETTERS.charAt(randomInt(LETTERS.length))).join(''),
  ).join('-');
/** However it was typed: with spaces, without dashes, in small letters. */
const tidy = (code: string) =>
  (
    code
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .match(/.{1,4}/g) ?? []
  ).join('-');

const schema = z
  .object({
    amount: moneyInput.refine((n) => n > 0, 'must be more than 0'),
    contactId: z.string().min(1).nullable().optional(),
    toName: z.string().trim().max(200).nullable().optional(),
    toEmail: z.email().max(254).nullable().optional(),
    message: z.string().trim().max(1000).nullable().optional(),
    /** The day it is emailed; today when left out or past. */
    sendOn: z.iso.date().nullable().optional(),
    endsOn: z.iso.date().nullable().optional(),
  })
  .strict();
export type GiftCardInput = z.input<typeof schema>;

export function getGiftCard(ctx: Ctx, id: string): GiftCard {
  const row = ctx.db.prepare(`${CARD} WHERE id = ?`).get(id) as GiftCard | undefined;
  if (row === undefined) throw notFound('Gift card', id);
  return row;
}

/** The cards, newest first, and what is still owed on them, by currency. */
export function giftCards(ctx: Ctx): { cards: GiftCard[]; owed: Record<string, number> } {
  const cards = ctx.db
    .prepare(`${CARD} ORDER BY created_at DESC, id DESC LIMIT 2000`)
    .all() as GiftCard[];
  const today = businessToday(ctx);
  const owed: Record<string, number> = {};
  for (const c of cards) {
    if (c.stoppedAt !== null || (c.endsOn !== null && c.endsOn < today)) continue;
    owed[c.currency] = (owed[c.currency] ?? 0) + c.leftCents;
  }
  return { cards, owed };
}

/** Makes a card that was paid for. `sourceRef`: the payment online, so it is made once. */
export function createGiftCard(ctx: Ctx, input: GiftCardInput, sourceRef?: string): GiftCard {
  const v = parseInput(schema, input, 'gift card');
  const today = businessToday(ctx);
  if (v.endsOn != null && v.endsOn <= today) {
    throw new SamError('VALIDATION', 'The card would end before it can be used');
  }
  if (v.contactId != null) getContact(ctx, v.contactId);
  if (sourceRef !== undefined) {
    const had = ctx.db.prepare(`${CARD} WHERE source_ref = ?`).get(sourceRef);
    if (had !== undefined) return had as GiftCard;
  }
  const id = ctx.newId();
  const text = (s: string | null | undefined) => (s === undefined || s === '' ? null : s);
  ctx.db
    .prepare(
      `INSERT INTO gift_cards (id, code, cents, currency, contact_id, to_name, to_email, message, send_on, ends_on,
         source_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      newCode(),
      toCents(v.amount),
      defaultCurrency(ctx),
      v.contactId ?? null,
      text(v.toName),
      text(v.toEmail),
      text(v.message),
      v.sendOn == null || v.sendOn < today ? today : v.sendOn,
      v.endsOn ?? null,
      sourceRef ?? null,
      timestamp(ctx),
    );
  return getGiftCard(ctx, id);
}

/** Pays an invoice, or as much of it as the card still has. */
export function useGiftCard(ctx: Ctx, invoiceId: string, code: string): Invoice {
  const card = ctx.db.prepare(`${CARD} WHERE code = ?`).get(tidy(code)) as GiftCard | undefined;
  if (card === undefined) throw new SamError('NOT_FOUND', 'No gift card has this code');
  const inv = getInvoice(ctx, invoiceId);
  if (card.stoppedAt !== null) throw new SamError('CONFLICT', 'This gift card was stopped');
  if (card.endsOn !== null && card.endsOn < businessToday(ctx)) {
    throw new SamError('CONFLICT', `This gift card ended on ${formatDate(card.endsOn)}`);
  }
  if (card.currency !== inv.currency) {
    throw new SamError('CONFLICT', `This card is in ${card.currency}, the invoice in ${inv.currency}`); // prettier-ignore
  }
  if (card.leftCents === 0) throw new SamError('CONFLICT', 'Nothing is left on this gift card');
  const cents = Math.min(card.leftCents, inv.balanceCents);
  return ctx.db.transaction(() => {
    const id = ctx.newId();
    const paid = recordPayment(ctx, inv.id, {
      amount: cents / 100,
      method: 'other',
      reference: `Gift card ${card.code} (${id.slice(-6)})`,
    });
    ctx.db
      .prepare(
        'INSERT INTO gift_card_uses (id, card_id, invoice_id, cents, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, card.id, inv.id, cents, timestamp(ctx));
    return paid;
  })();
}

/** Stops a card, or lets it work again. Giving money back is up to a person. */
export function stopGiftCard(ctx: Ctx, id: string, stopped: boolean): GiftCard {
  getGiftCard(ctx, id);
  ctx.db
    .prepare('UPDATE gift_cards SET stopped_at = ? WHERE id = ?')
    .run(stopped ? timestamp(ctx) : null, id);
  return getGiftCard(ctx, id);
}

/** Emails the cards whose day has come: to who it is for, or else to who bought it. */
export async function sendGiftCards(ctx: Ctx, transport: EmailTransport): Promise<number> {
  const settings = needSettings(ctx);
  const due = ctx.db
    .prepare(`${CARD} WHERE sent_at IS NULL AND stopped_at IS NULL AND send_on <= ? LIMIT 100`)
    .all(businessToday(ctx)) as GiftCard[];
  let sent = 0;
  for (const c of due) {
    const buyer = c.contactId === null ? null : getContact(ctx, c.contactId);
    const to = c.toEmail ?? buyer?.email ?? null;
    if (to === null) continue;
    const from = buyer === null ? '' : ` from ${[buyer.firstName, buyer.lastName].filter((n) => n !== null).join(' ') || (buyer.email ?? '')}`; // prettier-ignore
    const lines = [
      `Hi${c.toName === null ? '' : ` ${c.toName}`},`,
      `You have a gift card${c.toEmail === null ? '' : from} for ${formatMoney(c.cents, c.currency)} at ${settings.businessName}.`,
      ...(c.message === null ? [] : [`“${c.message}”`]),
      `Your code: ${c.code}`,
      'Give us the code when you pay. You can use it in parts.' +
        (c.endsOn === null ? '' : ` It works until ${formatDate(c.endsOn)}.`),
      settings.businessName,
      settings.postalAddress,
    ];
    try {
      await transport.send({
        from: { name: settings.fromName.replace(/[\r\n]+/g, ' '), address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        to,
        subject: `Your gift card for ${settings.businessName}`.replace(/[\r\n]+/g, ' '),
        text: lines.join('\n\n'),
        html: `<!doctype html><html><body>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n')}</body></html>`,
        headers: { 'X-SAM-Gift-Card': c.id },
        messageId: `${c.id}.gift`,
      });
    } catch {
      continue; // Tried again at the next turn; the screen shows that it was not sent yet.
    }
    ctx.db.prepare('UPDATE gift_cards SET sent_at = ? WHERE id = ?').run(timestamp(ctx), c.id);
    sent++;
  }
  return sent;
}

/** `days` after today, as the end of a card. */
export const giftCardEnd = (ctx: Ctx, days: number | null): string | null =>
  days === null ? null : addDays(businessToday(ctx), days);

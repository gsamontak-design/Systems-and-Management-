import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { createTask } from '../crm/activities.js';
import { findContactByEmail } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { addDays, businessDate, formatDate, needSettings } from '../revenue/documents.js';
import { sha256 } from '../security/secrets.js';
import type { User } from '../team/users.js';
import { invoiceNumbersIn } from '../util/invoiceNumbersIn.js';
import { formatBookingTime } from './booking.js';
import { bookingReference, WITHDRAW_DAYS } from './withdrawButton.js';

// ---------------------------------------------------------------- What came in

export interface Withdrawal {
  id: string;
  /** As on the customer's receipt. */
  receipt: string;
  name: string;
  reference: string;
  email: string;
  statedAt: string;
  contactId: string | null;
  bookingId: string | null;
  shopOrderId: string | null;
  invoiceId: string | null;
  /** The sale SAM found, in words; null when a person has to look for it. */
  sale: string | null;
  soldOn: string | null;
  /** 14 days after the sale. For goods the days start at delivery, which SAM doesn't know. */
  endsOn: string | null;
  receiptSentAt: string | null;
  receiptProblem: string | null;
  doneAt: string | null;
  doneBy: string | null;
}

interface Row {
  id: string; source_key: string; name: string; reference: string; email: string; stated_at: string;
  contact_id: string | null; booking_id: string | null; shop_order_id: string | null; invoice_id: string | null;
  sold_on: string | null; receipt_sent_at: string | null; receipt_problem: string | null; done_at: string | null;
  done_by: string | null; booking: string | null; order_number: string | null; invoice_number: number | null;
} // prettier-ignore

const receiptOf = (sourceKey: string) => sourceKey.slice(0, 8).toUpperCase();
const SELECT = `SELECT w.*, b.title AS booking, o.number AS order_number, i.number AS invoice_number
  FROM withdrawals w LEFT JOIN bookings b ON b.id = w.booking_id
  LEFT JOIN shop_orders o ON o.id = w.shop_order_id LEFT JOIN invoices i ON i.id = w.invoice_id`;
const fromRow = (r: Row): Withdrawal => ({
  id: r.id,
  receipt: receiptOf(r.source_key),
  name: r.name,
  reference: r.reference,
  email: r.email,
  statedAt: r.stated_at,
  contactId: r.contact_id,
  bookingId: r.booking_id,
  shopOrderId: r.shop_order_id,
  invoiceId: r.invoice_id,
  sale:
    r.booking !== null
      ? `Booking “${r.booking}”`
      : r.order_number !== null
        ? `Order ${r.order_number}`
        : r.invoice_number !== null
          ? `INV-${String(r.invoice_number)}`
          : null,
  soldOn: r.sold_on,
  endsOn: r.sold_on === null ? null : addDays(r.sold_on, WITHDRAW_DAYS),
  receiptSentAt: r.receipt_sent_at,
  receiptProblem: r.receipt_problem,
  doneAt: r.done_at,
  doneBy: r.done_by,
});

/** The newest 500, the open ones first. */
export function listWithdrawals(ctx: Ctx): Withdrawal[] {
  return (
    ctx.db
      .prepare(`${SELECT} ORDER BY w.done_at IS NOT NULL, w.stated_at DESC, w.rowid DESC LIMIT 500`)
      .all() as Row[]
  ).map(fromRow);
}

interface Sale {
  bookingId: string | null;
  shopOrderId: string | null;
  invoiceId: string | null;
  soldOn: string;
}

/**
 * The sale the words name, only when it was made with the same email address: anyone can type
 * someone else's number.
 */
function findSale(ctx: Ctx, reference: string, email: string): Sale | null {
  const none = { bookingId: null, shopOrderId: null, invoiceId: null };
  const contactId = findContactByEmail(ctx, email)?.id ?? '';
  const day = (iso: string) => (iso.length === 10 ? iso : businessDate(ctx, new Date(iso)));
  const found: Sale[] = [];
  const said = new Set(reference.toUpperCase().match(/[A-Z0-9-]+/g) ?? []);
  const bookings = ctx.db
    .prepare('SELECT id, created_at AS at FROM bookings WHERE lower(email) = lower(?) OR contact_id = ?')
    .all(email, contactId) as { id: string; at: string }[]; // prettier-ignore
  for (const b of bookings) {
    if (said.has(bookingReference(b))) found.push({ ...none, bookingId: b.id, soldOn: day(b.at) });
  }
  const orders = ctx.db
    .prepare('SELECT id, number, ordered_at AS at FROM shop_orders WHERE contact_id = ?')
    .all(contactId) as { id: string; number: string; at: string }[];
  for (const o of orders) {
    const number = o.number.replace(/^#/, '').toUpperCase();
    if (said.has(number)) found.push({ ...none, shopOrderId: o.id, soldOn: day(o.at) });
  }
  for (const n of invoiceNumbersIn(reference)) {
    const i = ctx.db
      .prepare(
        `SELECT id, coalesce(issue_date, created_at) AS at FROM invoices
         WHERE number = ? AND contact_id = ? AND status <> 'draft'`,
      )
      .get(n, contactId) as { id: string; at: string } | undefined;
    if (i !== undefined) found.push({ ...none, invoiceId: i.id, soldOn: day(i.at) });
  }
  // Two sales named: a person looks at it.
  return found.length === 1 ? (found[0] ?? null) : null;
}

const statementSchema = z.object({
  id: z.string().regex(/^[0-9a-f-]{36}$/),
  name: z.string().trim().min(1).max(200),
  reference: z.string().trim().min(1).max(300),
  email: z.email().max(254),
});

/** Keeps a withdrawal as it was stated. The same one sent twice is one. */
export function receiveWithdrawal(ctx: Ctx, input: unknown, at: Date): void {
  const v = parseInput(statementSchema, input, 'withdrawal');
  const key = `${v.id.replaceAll('-', '')}:${sha256(JSON.stringify([v.id, v.name, v.reference, v.email]))}`;
  if (ctx.db.prepare('SELECT 1 FROM withdrawals WHERE source_key = ?').get(key) !== undefined)
    return;
  const contact = findContactByEmail(ctx, v.email);
  const sale = findSale(ctx, v.reference, v.email);
  const statedAt = at.toISOString();
  const statedOn = businessDate(ctx, at);
  ctx.db.transaction(() => {
    const id = ctx.newId();
    ctx.db
      .prepare(
        `INSERT INTO withdrawals (id, source_key, name, reference, email, stated_at, contact_id, booking_id,
           shop_order_id, invoice_id, sold_on, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, key, v.name, v.reference, v.email, statedAt, contact?.id ?? null, sale?.bookingId ?? null,
        sale?.shopOrderId ?? null, sale?.invoiceId ?? null, sale?.soldOn ?? null, timestamp(ctx),
      ); // prettier-ignore
    createTask(ctx, {
      title: `${v.name} withdraws from ${v.reference}`.slice(0, 200),
      priority: 'high',
      dueAt: new Date(at.getTime() + 86_400_000).toISOString(),
      details: [
        `Stated on ${formatDate(statedOn)} by ${v.email}. Look under Money > Withdrawals.`,
        sale === null
          ? 'SAM found no sale with this number and email address. Please look for it.'
          : `Sold on ${formatDate(sale.soldOn)}; 14 days later is ${formatDate(addDays(sale.soldOn, WITHDRAW_DAYS))}. For goods the days start at delivery.`,
        'Nothing was cancelled or paid back. Decide, answer the customer, and do that yourself.',
      ].join('\n'),
      ...(contact === null ? {} : { contactId: contact.id }),
    });
    recordEvent(ctx, {
      type: 'withdrawal.received',
      ...(contact === null ? { anonymousId: 'sam' } : { contactId: contact.id }),
      source: 'system',
      occurredAt: statedAt,
      properties: { name: v.name, reference: v.reference },
      idempotencyKey: `withdrawal:${id}`,
    });
  })();
}

/** Marks one as dealt with, or open again. */
export function setWithdrawalDone(ctx: Ctx, user: User, id: string, done: boolean): void {
  const changed = ctx.db
    .prepare('UPDATE withdrawals SET done_at = ?, done_by = ? WHERE id = ?')
    .run(done ? timestamp(ctx) : null, done ? user.name : null, id).changes;
  if (changed === 0) throw notFound('Withdrawal', id);
}

/** The dated receipt with what was stated, to the address the customer gave. */
export async function sendWithdrawalReceipts(
  ctx: Ctx,
  transport: EmailTransport,
): Promise<{ sent: number; failed: number }> {
  const waiting = ctx.db
    .prepare(`${SELECT} WHERE w.receipt_sent_at IS NULL ORDER BY w.rowid LIMIT 100`)
    .all() as Row[];
  const out = { sent: 0, failed: 0 };
  if (waiting.length === 0) return out;
  const settings = needSettings(ctx);
  const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
  for (const w of waiting.map(fromRow)) {
    const lines = [
      'Hello,',
      `We received your withdrawal on ${formatBookingTime(w.statedAt, settings.timezone ?? 'UTC')}. This is your receipt, number ${w.receipt}. Please keep it.`,
      'Your statement: I withdraw from this contract.',
      `Contract: ${w.reference}`,
      `Name: ${w.name}`,
      `Email: ${w.email}`,
      'We will write to you about what happens next.',
      'Was this not you? Please tell us by replying.',
      settings.businessName,
    ];
    try {
      await transport.send({
        from: { name: oneLine(settings.fromName), address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        to: w.email,
        subject: oneLine(`Receipt of your withdrawal, ${settings.businessName}`),
        text: lines.join('\n\n'),
        html: `<!doctype html><html><body>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('\n')}</body></html>`,
        headers: {},
        messageId: `withdrawal.${w.id}`,
      });
    } catch (error) {
      // Tried again on the next round; the screen says that it has not gone out.
      const why = error instanceof Error ? error.message : 'not sent';
      ctx.db.prepare('UPDATE withdrawals SET receipt_problem = ? WHERE id = ?').run(why.slice(0, 500), w.id); // prettier-ignore
      out.failed++;
      continue;
    }
    ctx.db
      .prepare('UPDATE withdrawals SET receipt_sent_at = ?, receipt_problem = NULL WHERE id = ?')
      .run(timestamp(ctx), w.id);
    out.sent++;
  }
  return out;
}

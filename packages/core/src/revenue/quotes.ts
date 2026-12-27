import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal, updateDeal } from '../crm/deals.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { EmailTransport, Message } from '../channels/email.js';
import { recordEvent } from '../events/events.js';
import { requirePermission, type User } from '../team/users.js';
import { approvalReason, getApprovalRule } from './approvals.js';
import { applyPicks, checkChoices, hasChoices, worstTotals } from './choices.js';
import { signTrackingToken, verifyTrackingToken } from '../security/tracking.js';
import { checkParagraphs, giveCode } from './documentCodes.js';
import { getSettings } from '../settings/settings.js';
import {
  addDays,
  businessToday,
  formatDate,
  needSettings,
  sendDocumentEmail,
  type Paragraph,
} from './documents.js';
import {
  buildLines,
  linesForEmail,
  loadLines,
  quoteLinesInput,
  saveLines,
  totalsOf,
  type LineItem,
} from './lines.js';
import { currencyInput, defaultCurrency, formatMoney } from './money.js';
import { stagesInWords } from './stages.js';

/**
 * Quotes: a priced offer the customer accepts or declines from a link in the email. An
 * accepted quote sets its deal's amount and can become an invoice in one step.
 */
export type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'declined' | 'expired';
/** 'needed' is worked out from the workspace rule; the others are stored. */
export type ApprovalStatus = 'needed' | 'pending' | 'approved' | 'rejected';

export interface Quote {
  id: string;
  /** Shown as Q-1001. */
  number: number;
  title: string;
  status: QuoteStatus;
  dealId: string | null;
  contactId: string | null;
  companyId: string | null;
  currency: string;
  /** Last day it can be accepted (YYYY-MM-DD), or null for no limit. */
  validUntil: string | null;
  notes: string | null;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  lines: LineItem[];
  sentAt: string | null;
  /** When the customer first opened its page. */
  openedAt: string | null;
  decidedAt: string | null;
  /** The name the customer typed when accepting, or the team member who marked it. */
  decidedBy: string | null;
  decisionNote: string | null;
  /** Null when the quote doesn't need an admin's yes before it is sent. */
  approvalStatus: ApprovalStatus | null;
  /** Why it needs approval (from the workspace rule), or null. */
  approvalReason: string | null;
  approvalRequestedBy: string | null;
  approvalRequestedByName: string | null;
  approvalRequestedAt: string | null;
  approvalDecidedBy: string | null;
  approvalDecidedByName: string | null;
  approvalDecidedAt: string | null;
  approvalNote: string | null;
  createdAt: string;
  updatedAt: string;
}

interface QuoteRow {
  id: string;
  number: number;
  title: string;
  status: QuoteStatus;
  deal_id: string | null;
  contact_id: string | null;
  company_id: string | null;
  currency: string;
  valid_until: string | null;
  notes: string | null;
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  total_cents: number;
  sent_at: string | null;
  opened_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  approval_status: 'pending' | 'approved' | 'rejected' | null;
  approval_requested_by: string | null;
  approval_requested_at: string | null;
  approval_decided_by: string | null;
  approval_decided_at: string | null;
  approval_note: string | null;
  created_at: string;
  updated_at: string;
}

const userName = (ctx: Ctx, id: string | null): string | null =>
  id === null
    ? null
    : ((
        ctx.db.prepare('SELECT name FROM users WHERE id = ?').get(id) as
          { name: string } | undefined
      )?.name ?? null);

/**
 * A draft needs approval only while its totals match the workspace rule: then it is 'needed'
 * until asked for, or the stored answer. Sent quotes keep what was stored.
 */
function approvalOf(
  ctx: Ctx,
  r: QuoteRow,
  lines: LineItem[],
): { approvalStatus: ApprovalStatus | null; approvalReason: string | null } {
  const reason =
    r.status === 'draft'
      ? (worstTotals(lines, getApprovalRule(ctx).maxDiscountPercent)
          .map((t) => approvalReason(ctx, t))
          .find((x) => x !== null) ?? null)
      : null;
  return {
    approvalStatus:
      r.status !== 'draft'
        ? r.approval_status
        : reason === null
          ? null
          : (r.approval_status ?? 'needed'),
    approvalReason: reason,
  };
}

const fromRow = (ctx: Ctx, r: QuoteRow, lines = loadLines(ctx, { quoteId: r.id })): Quote => ({
  id: r.id,
  number: r.number,
  title: r.title,
  status: r.status,
  dealId: r.deal_id,
  contactId: r.contact_id,
  companyId: r.company_id,
  currency: r.currency,
  validUntil: r.valid_until,
  notes: r.notes,
  subtotalCents: r.subtotal_cents,
  discountCents: r.discount_cents,
  taxCents: r.tax_cents,
  totalCents: r.total_cents,
  lines,
  sentAt: r.sent_at,
  openedAt: r.opened_at,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
  decisionNote: r.decision_note,
  ...approvalOf(ctx, r, lines),
  approvalRequestedBy: r.approval_requested_by,
  approvalRequestedByName: userName(ctx, r.approval_requested_by),
  approvalRequestedAt: r.approval_requested_at,
  approvalDecidedBy: r.approval_decided_by,
  approvalDecidedByName: userName(ctx, r.approval_decided_by),
  approvalDecidedAt: r.approval_decided_at,
  approvalNote: r.approval_note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const quoteLabel = (q: { number: number }) => `Q-${String(q.number)}`;

const quoteSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    dealId: z.string().min(1).nullable().optional(),
    contactId: z.string().min(1).nullable().optional(),
    companyId: z.string().min(1).nullable().optional(),
    currency: currencyInput.optional(),
    /** How many days the customer has to accept; 0 means no limit. Default 30. */
    validDays: z.number().int().min(0).max(365).optional(),
    notes: z.string().trim().min(1).max(5000).nullable().optional(),
    lines: quoteLinesInput,
  })
  .strict();
export type QuoteInput = z.input<typeof quoteSchema>;

export function getQuote(ctx: Ctx, id: string): Quote {
  const row = ctx.db.prepare('SELECT * FROM quotes WHERE id = ?').get(id) as QuoteRow | undefined;
  if (row === undefined) throw notFound('Quote', id);
  return fromRow(ctx, row);
}

export function findQuoteByNumber(ctx: Ctx, number: number): Quote | null {
  const row = ctx.db.prepare('SELECT id FROM quotes WHERE number = ?').get(number) as
    { id: string } | undefined;
  return row === undefined ? null : getQuote(ctx, row.id);
}

/** Links (deal, contact, company) checked, with the deal's people filled in. */
function links(
  ctx: Ctx,
  v: {
    dealId?: string | null | undefined;
    contactId?: string | null | undefined;
    companyId?: string | null | undefined;
  },
  current: { dealId: string | null; contactId: string | null; companyId: string | null },
) {
  const dealId = v.dealId === undefined ? current.dealId : v.dealId;
  const deal = dealId === null ? null : getDeal(ctx, dealId);
  const contactId =
    v.contactId === undefined ? (current.contactId ?? deal?.contactId ?? null) : v.contactId;
  const companyId =
    v.companyId === undefined ? (current.companyId ?? deal?.companyId ?? null) : v.companyId;
  if (contactId !== null) getContact(ctx, contactId);
  if (companyId !== null) getCompany(ctx, companyId);
  return { dealId, deal, contactId, companyId };
}

export function createQuote(ctx: Ctx, input: QuoteInput): Quote {
  const v = parseInput(quoteSchema, input, 'quote');
  const l = links(ctx, v, { dealId: null, contactId: null, companyId: null });
  const currency = v.currency ?? l.deal?.currency ?? defaultCurrency(ctx);
  const lines = checkChoices(buildLines(ctx, v.lines, currency, l));
  const totals = totalsOf(lines);
  const validDays = v.validDays ?? 30;
  const id = ctx.newId();
  const now = timestamp(ctx);
  return ctx.db.transaction(() => {
    const next = (
      ctx.db.prepare('SELECT max(number) AS n FROM quotes WHERE number > 1000').get() as {
        n: number | null;
      }
    ).n;
    ctx.db
      .prepare(
        `INSERT INTO quotes (id, number, title, status, deal_id, contact_id, company_id, currency, valid_until, notes,
           subtotal_cents, discount_cents, tax_cents, total_cents, created_at, updated_at)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        (next ?? 1000) + 1,
        v.title,
        l.dealId,
        l.contactId,
        l.companyId,
        currency,
        validDays === 0 ? null : addDays(businessToday(ctx), validDays),
        v.notes ?? null,
        totals.subtotalCents,
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        now,
        now,
      );
    saveLines(ctx, { quoteId: id }, lines);
    return getQuote(ctx, id);
  })();
}

/** Changes a draft quote. Sent quotes can't change: make a new one instead. */
export function updateQuote(
  ctx: Ctx,
  id: string,
  patch: Partial<Omit<QuoteInput, 'validDays'>> & { validUntil?: string | null },
): Quote {
  const { validUntil, ...rest } = patch;
  if (
    validUntil !== undefined &&
    validUntil !== null &&
    !z.iso.date().safeParse(validUntil).success
  ) {
    throw new SamError('VALIDATION', 'validUntil must be a date like 2026-12-31');
  }
  const v = parseInput(quoteSchema.omit({ validDays: true }).partial(), rest, 'quote change');
  const q = getQuote(ctx, id);
  if (q.status !== 'draft') {
    throw new SamError('CONFLICT', `${quoteLabel(q)} was already sent; make a new quote instead`);
  }
  const l = links(ctx, v, q);
  const currency = v.currency ?? q.currency;
  if (currency !== q.currency && v.lines === undefined) {
    throw new SamError('VALIDATION', 'Give the lines again when changing the currency');
  }
  const lines =
    v.lines === undefined
      ? q.lines.map((x) => ({ ...x }))
      : checkChoices(buildLines(ctx, v.lines, currency, l));
  const totals = totalsOf(lines);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE quotes SET title = ?, deal_id = ?, contact_id = ?, company_id = ?, currency = ?, valid_until = ?,
           notes = ?, subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        v.title ?? q.title,
        l.dealId,
        l.contactId,
        l.companyId,
        currency,
        validUntil === undefined ? q.validUntil : validUntil,
        v.notes === undefined ? q.notes : v.notes,
        totals.subtotalCents,
        totals.discountCents,
        totals.taxCents,
        totals.totalCents,
        timestamp(ctx),
        q.id,
      );
    if (v.lines !== undefined) saveLines(ctx, { quoteId: q.id }, lines);
    // New prices or discounts need a new yes.
    if (q.approvalStatus !== null && q.approvalStatus !== 'needed' && pricesChanged(q, lines)) {
      ctx.db
        .prepare(
          `UPDATE quotes SET approval_status = NULL, approval_requested_by = NULL,
             approval_requested_at = NULL, approval_decided_by = NULL, approval_decided_at = NULL,
             approval_note = NULL WHERE id = ?`,
        )
        .run(q.id);
    }
  })();
  return getQuote(ctx, q.id);
}

const priceKey = (lines: Omit<LineItem, 'id'>[]) =>
  JSON.stringify(
    lines.map((l) => [
      l.name,
      l.quantity,
      l.unitPriceCents,
      l.discountBp,
      l.taxRateBp,
      l.optional,
      l.picked,
      l.choice,
    ]),
  );

function pricesChanged(q: Quote, lines: Omit<LineItem, 'id'>[]): boolean {
  return priceKey(q.lines) !== priceKey(lines);
}

export function deleteQuote(ctx: Ctx, id: string): void {
  const q = getQuote(ctx, id);
  if (q.status !== 'draft') throw new SamError('CONFLICT', 'Only draft quotes can be deleted');
  ctx.db.prepare('DELETE FROM quotes WHERE id = ?').run(q.id);
}

export function listQuotes(
  ctx: Ctx,
  options: {
    status?: QuoteStatus;
    contactId?: string;
    dealId?: string;
    /** Only this many, the newest first. */ latest?: number;
  } = {},
): Quote[] {
  return (
    ctx.db
      .prepare(
        `SELECT * FROM quotes WHERE (? IS NULL OR status = ?) AND (? IS NULL OR contact_id = ?)
           AND (? IS NULL OR deal_id = ?) ORDER BY number DESC LIMIT ?`,
      )
      .all(
        options.status ?? null,
        options.status ?? null,
        options.contactId ?? null,
        options.contactId ?? null,
        options.dealId ?? null,
        options.dealId ?? null,
        options.latest ?? -1,
      ) as QuoteRow[]
  ).map((r) => fromRow(ctx, r));
}

/** The customer's accept link, when the business has a public address. */
export function quoteLink(ctx: Ctx, quote: Quote): string | null {
  const base = getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '');
  if (base === undefined || quote.contactId === null) return null;
  const token = signTrackingToken(ctx, {
    kind: 'quote',
    contactId: quote.contactId,
    messageId: quote.id,
    label: quoteSummary(quote).slice(0, 200),
  });
  return `${base}/q/${token}`;
}

/** The quote, when it may go to its customer now; else says why not. */
export function sendableQuote(ctx: Ctx, id: string): Quote & { contactId: string } {
  const q = getQuote(ctx, id);
  if (q.status !== 'draft' && q.status !== 'sent') {
    throw new SamError('CONFLICT', `${quoteLabel(q)} is ${q.status}`);
  }
  if (q.contactId === null)
    throw new SamError('VALIDATION', 'The quote has no contact to send it to');
  if (q.status === 'draft' && q.approvalStatus !== null && q.approvalStatus !== 'approved') {
    throw new SamError(
      'CONFLICT',
      `${quoteLabel(q)} needs approval before it is sent, because ${q.approvalReason ?? 'of the workspace rule'}`,
    );
  }
  if (q.validUntil !== null && q.validUntil < businessToday(ctx)) {
    throw new SamError('CONFLICT', `${quoteLabel(q)} has expired; make a new quote instead`);
  }
  return { ...q, contactId: q.contactId };
}

/**
 * Emails the quote to its contact, with the lines and a link to accept it, or to `signUrl` when
 * they are to sign it.
 */
export async function sendQuote(
  ctx: Ctx,
  transport: EmailTransport,
  id: string,
  signUrl?: string,
): Promise<Message> {
  const settings = needSettings(ctx);
  const q = sendableQuote(ctx, id);
  const contact = getContact(ctx, q.contactId);
  giveCode(ctx, 'quote', q.id);
  const link = signUrl ?? quoteLink(ctx, q);
  const intro: Paragraph[] = [
    `Hi ${contact.firstName ?? 'there'},`,
    `Here is your quote ${quoteLabel(q)} from ${settings.businessName}: ${q.title}.`,
  ];
  const stages = stagesInWords(ctx, q.id);
  const outro: Paragraph[] = [
    ...(stages === null ? [] : [stages]),
    ...(q.notes === null ? [] : [q.notes]),
    ...(q.validUntil === null ? [] : [`This quote is valid until ${formatDate(q.validUntil)}.`]),
    link === null
      ? 'To accept, just reply to this email.'
      : {
          label:
            signUrl !== undefined
              ? 'Read and sign the quote'
              : hasChoices(q.lines)
                ? 'Choose what you want, and accept or decline'
                : 'Accept or decline the quote',
          url: link,
        },
    ...checkParagraphs(ctx, 'quote', q.id),
  ];
  const message = await sendDocumentEmail(ctx, transport, {
    contactId: contact.id,
    subject: `Quote ${quoteLabel(q)} from ${settings.businessName}: ${q.title}`,
    intro,
    table: linesForEmail(q.lines, q, q.currency),
    outro,
  });
  quoteSent(ctx, q);
  return message;
}

/** Marks a quote as sent to its customer, however it went. */
export function quoteSent(ctx: Ctx, q: Quote & { contactId: string }): void {
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      "UPDATE quotes SET status = 'sent', sent_at = coalesce(sent_at, ?), updated_at = ? WHERE id = ?",
    )
    .run(now, now, q.id);
  recordEvent(ctx, {
    type: 'quote.sent',
    contactId: q.contactId,
    source: 'system',
    properties: {
      quoteId: q.id,
      number: quoteLabel(q),
      total: q.totalCents / 100,
      currency: q.currency,
    },
  });
}

/** Marks quotes past their last day as expired. Returns how many. */
export function expireQuotes(ctx: Ctx): number {
  return ctx.db
    .prepare(
      "UPDATE quotes SET status = 'expired', updated_at = ? WHERE status = 'sent' AND valid_until < ?",
    )
    .run(timestamp(ctx), businessToday(ctx)).changes;
}

/**
 * Records the customer's (or the team's) decision on a sent quote. Accepting sets the
 * deal's amount to the quote's total.
 */
export function decideQuote(
  ctx: Ctx,
  id: string,
  input: {
    decision: 'accepted' | 'declined';
    by: string;
    note?: string | null;
    at?: Date;
    /** The optional lines taken, by id; left out, those picked to begin with. */
    picks?: string[];
    /** The total the customer was shown. It is worked out again here and must match. */
    totalCents?: number;
  },
): Quote {
  let q = getQuote(ctx, id);
  if (q.status === input.decision) return q;
  if (q.status !== 'sent') {
    throw new SamError(
      'CONFLICT',
      `${quoteLabel(q)} is ${q.status}, so it can't be ${input.decision}`,
    );
  }
  if (q.validUntil !== null && q.validUntil < businessToday(ctx)) {
    expireQuotes(ctx);
    throw new SamError('CONFLICT', `${quoteLabel(q)} has expired`);
  }
  const by = input.by.trim().slice(0, 200);
  if (by === '') throw new SamError('VALIDATION', 'Say who decided');
  const note = input.note?.trim().slice(0, 2000) ?? '';
  const at = (input.at ?? ctx.now()).toISOString();
  const lines =
    input.decision === 'accepted' && input.picks !== undefined
      ? applyPicks(q.lines, input.picks)
      : q.lines;
  const totals = totalsOf(lines);
  if (
    input.decision === 'accepted' &&
    input.totalCents !== undefined &&
    input.totalCents !== totals.totalCents
  ) {
    throw new SamError(
      'CONFLICT',
      `The total shown for ${quoteLabel(q)} doesn't match what was picked`,
    );
  }
  q = { ...q, ...totals, lines };
  ctx.db.transaction(() => {
    const pick = ctx.db.prepare('UPDATE line_items SET picked = ? WHERE id = ?');
    for (const l of lines) if (l.optional === true) pick.run(l.picked === true ? 1 : 0, l.id);
    ctx.db
      .prepare(
        `UPDATE quotes SET subtotal_cents = ?, discount_cents = ?, tax_cents = ?, total_cents = ? WHERE id = ?`,
      )
      .run(totals.subtotalCents, totals.discountCents, totals.taxCents, totals.totalCents, q.id);
    ctx.db
      .prepare(
        'UPDATE quotes SET status = ?, decided_at = ?, decided_by = ?, decision_note = ?, updated_at = ? WHERE id = ?',
      )
      .run(input.decision, at, by, note === '' ? null : note, timestamp(ctx), q.id);
    if (input.decision === 'accepted' && q.dealId !== null) {
      updateDeal(ctx, q.dealId, { amount: q.totalCents / 100, currency: q.currency });
    }
    if (q.contactId !== null) {
      recordEvent(ctx, {
        type: `quote.${input.decision}`,
        contactId: q.contactId,
        source: 'system',
        occurredAt: at,
        properties: {
          quoteId: q.id,
          number: quoteLabel(q),
          total: q.totalCents / 100,
          currency: q.currency,
          by,
        },
      });
    }
  })();
  return getQuote(ctx, q.id);
}

/** What a quote link is for, or null if it isn't a genuine link to an existing quote. */
export function quoteForToken(ctx: Ctx, token: string): Quote | null {
  const p = verifyTrackingToken(ctx, token);
  if (p?.kind !== 'quote') return null;
  const row = ctx.db.prepare('SELECT 1 FROM quotes WHERE id = ?').get(p.messageId);
  return row === undefined ? null : getQuote(ctx, p.messageId);
}

/** Remembers the first time the customer opened a sent quote, and tells the seller once. */
export function recordQuoteOpened(ctx: Ctx, token: string, at: Date = ctx.now()): Quote {
  const q = quoteForToken(ctx, token);
  if (q === null) throw new SamError('VALIDATION', 'This quote link is not valid');
  if (q.openedAt !== null || q.status === 'draft') return q;
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE quotes SET opened_at = ? WHERE id = ?').run(at.toISOString(), q.id);
    if (q.contactId !== null) {
      recordEvent(ctx, {
        type: 'quote.opened',
        contactId: q.contactId,
        source: 'system',
        occurredAt: at.toISOString(),
        properties: { quoteId: q.id, number: quoteLabel(q), title: q.title },
      });
    }
  })();
  return getQuote(ctx, q.id);
}

/** The customer's answer from the quote link (directly or through the relay). */
export function answerQuote(
  ctx: Ctx,
  token: string,
  input: {
    decision: 'accepted' | 'declined';
    name: string;
    note?: string | null;
    at?: Date;
    picks?: string[];
    totalCents?: number;
  },
): Quote {
  const q = quoteForToken(ctx, token);
  if (q === null) throw new SamError('VALIDATION', 'This quote link is not valid');
  return decideQuote(ctx, q.id, { ...input, by: input.name });
}

/** A plain summary for the customer's quote page. */
export function quoteSummary(q: Quote): string {
  return `${quoteLabel(q)}: ${q.title}, ${formatMoney(q.totalCents, q.currency)}`;
}

/** Where an approval event goes on the timeline (contact, deal or company), if anywhere. */
function approvalEvent(
  ctx: Ctx,
  q: Quote,
  type: 'quote.approval_requested' | 'quote.approval_decided',
  properties: Record<string, unknown>,
): void {
  const link =
    q.contactId !== null
      ? { contactId: q.contactId }
      : q.dealId !== null
        ? { dealId: q.dealId }
        : q.companyId !== null
          ? { companyId: q.companyId }
          : null;
  if (link === null) return;
  recordEvent(ctx, {
    type,
    ...link,
    source: 'user',
    properties: { quoteId: q.id, number: quoteLabel(q), ...properties },
  });
}

/** Asks an admin to approve a draft quote that the workspace rule says needs it. */
export function requestQuoteApproval(ctx: Ctx, user: User, id: string): Quote {
  const q = getQuote(ctx, id);
  if (q.status !== 'draft') throw new SamError('CONFLICT', `${quoteLabel(q)} was already sent`);
  if (q.approvalStatus === null) {
    throw new SamError('VALIDATION', `${quoteLabel(q)} doesn't need approval`);
  }
  if (q.approvalStatus === 'pending' || q.approvalStatus === 'approved') return q;
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE quotes SET approval_status = 'pending', approval_requested_by = ?,
           approval_requested_at = ?, approval_decided_by = NULL, approval_decided_at = NULL,
           approval_note = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(user.id, at, at, q.id);
    approvalEvent(ctx, q, 'quote.approval_requested', {
      requestedBy: user.id,
      by: user.name,
      reason: q.approvalReason,
    });
  })();
  return getQuote(ctx, q.id);
}

/** An admin or owner approves or rejects a draft quote's discount, with an optional note. */
export function decideQuoteApproval(
  ctx: Ctx,
  user: User,
  id: string,
  input: { decision: 'approved' | 'rejected'; note?: string | null },
): Quote {
  requirePermission(user, 'configure');
  const q = getQuote(ctx, id);
  if (q.status !== 'draft') throw new SamError('CONFLICT', `${quoteLabel(q)} was already sent`);
  if (q.approvalStatus === null) {
    throw new SamError('VALIDATION', `${quoteLabel(q)} doesn't need approval`);
  }
  const note = input.note?.trim().slice(0, 2000) ?? '';
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE quotes SET approval_status = ?, approval_decided_by = ?, approval_decided_at = ?,
           approval_note = ?, updated_at = ? WHERE id = ?`,
      )
      .run(input.decision, user.id, at, note === '' ? null : note, at, q.id);
    approvalEvent(ctx, q, 'quote.approval_decided', {
      decision: input.decision,
      requestedBy: q.approvalRequestedBy,
      by: user.name,
      ...(note === '' ? {} : { note }),
    });
  })();
  return getQuote(ctx, q.id);
}

/** What the public API's description is made from. */
export const quoteSchemas = {
  create: quoteSchema,
  update: quoteSchema
    .omit({ validDays: true })
    .partial()
    .extend({ validUntil: z.iso.date().nullable().optional() }),
};

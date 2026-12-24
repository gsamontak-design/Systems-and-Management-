import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { getRelayConnection, oldRelay } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { sha256 } from '../security/secrets.js';
import { inParts, sealForLink } from '../service/portal.js';
import { addDays, businessDate, businessToday, formatDate, needSettings } from './documents.js';
import { documentPagesOn, giveCode } from './documentCodes.js';
import { invoiceLabel, listInvoices, rightPaymentLink, type Invoice } from './invoices.js';
import { formatMoney } from './money.js';
import {
  accountFor,
  getPayDetails,
  lastFour,
  shownPayWays,
  type ShownPayWay,
} from './payDetails.js';
import { listQuotes, quoteLabel, type Quote } from './quotes.js';

/**
 * Two kinds of online page for a document, both sealed with a secret only its holder has:
 * "is this really from you?", opened with the printed code, and the page to pay an invoice on.
 * Neither says who the customer is. The shapes match packages/relay/src/documentPages.ts.
 */
export interface CheckPage {
  businessName: string;
  /** "invoice" or "quote". */
  kind: string;
  label: string;
  date: string;
  amount: string;
  /** "open", "paid", "cancelled", "accepted", "declined" or "expired". */
  state: string;
  owed: string | null;
  /** The last 4 characters of the account to pay to. */
  account: string | null;
  contact: string[];
}
export interface PayPage {
  businessName: string;
  label: string;
  state: string;
  owed: string;
  due: string | null;
  ways: ShownPayWay[];
  cardUrl: string | null;
}

/** Must match packages/relay/src/crypto.ts. */
export const CHECK_INFO = 'sam-check-v1';
export const PAY_INFO = 'sam-pay-v1';

const invoiceState = (i: Invoice) => (i.status === 'void' ? 'cancelled' : i.status);

function checkPages(ctx: Ctx) {
  const settings = needSettings(ctx);
  const shared = {
    businessName: settings.businessName,
    contact: [settings.fromEmail, settings.postalAddress],
  };
  const details = getPayDetails(ctx);
  const today = businessToday(ctx);
  const day = (iso: string) => businessDate(ctx, new Date(iso));
  const invoice = (i: Invoice): CheckPage => {
    const bank = accountFor(details, i.currency);
    return {
      ...shared,
      kind: 'invoice',
      label: invoiceLabel(i),
      date: formatDate(i.issueDate ?? day(i.createdAt)),
      amount: formatMoney(i.totalCents, i.currency),
      state: invoiceState(i),
      owed: i.status === 'open' ? formatMoney(i.balanceCents, i.currency) : null,
      account: i.status === 'open' && bank !== null ? lastFour(bank) : null,
    };
  };
  const quote = (q: Quote): CheckPage => ({
    ...shared,
    kind: 'quote',
    label: quoteLabel(q),
    date: formatDate(day(q.sentAt ?? q.createdAt)),
    amount: formatMoney(q.totalCents, q.currency),
    state:
      q.status !== 'sent'
        ? q.status
        : q.validUntil !== null && q.validUntil < today
          ? 'expired'
          : 'open',
    owed: null,
    account: null,
  });
  return { invoice, quote };
}

const payPage = (ctx: Ctx, i: Invoice): PayPage => ({
  businessName: needSettings(ctx).businessName,
  label: invoiceLabel(i),
  state: invoiceState(i),
  owed: formatMoney(i.balanceCents, i.currency),
  due: i.dueDate === null ? null : formatDate(i.dueDate),
  ways: shownPayWays(ctx, i),
  cardUrl: i.status === 'open' ? rightPaymentLink(ctx, i) : null,
});

const SENT = 'document_pages_sent';
// shortcut: the newest 2000 of each from the last two years; older codes can't be confirmed.
const NEWEST = 2000;
const DAYS = 730;

/** Sends the pages to the relay, or takes them away when they were switched off. */
export async function publishDocumentPages(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ pages: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const before = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(SENT) as string | undefined;
  const on = documentPagesOn(ctx);
  if (!on && before === undefined) return { pages: 0 };
  // The screen where this is switched on says that the relay is too old.
  if (!relayCan(ctx, 'checks')) return { pages: 0 };
  const today = businessToday(ctx);
  const since = addDays(today, -DAYS);
  const pages: { token: string; info: string; view: CheckPage | PayPage }[] = [];
  if (on) {
    const view = checkPages(ctx);
    const recent = (iso: string | null) => iso !== null && iso.slice(0, 10) >= since;
    for (const i of listInvoices(ctx, {})
      .filter((x) => x.status !== 'draft' && recent(x.issueDate))
      .slice(0, NEWEST)) {
      const { code, payToken } = giveCode(ctx, 'invoice', i.id);
      pages.push({ token: code, info: CHECK_INFO, view: view.invoice(i) });
      if (payToken !== null) pages.push({ token: payToken, info: PAY_INFO, view: payPage(ctx, i) });
    }
    for (const q of listQuotes(ctx, {})
      .filter((x) => x.status !== 'draft' && recent(x.sentAt ?? x.createdAt))
      .slice(0, NEWEST)) {
      const { code } = giveCode(ctx, 'quote', q.id);
      pages.push({ token: code, info: CHECK_INFO, view: view.quote(q) });
    }
  }
  // Sent again when something changed, and once a day so they don't run out.
  const now = sha256(JSON.stringify([conn.siteId, on ? today : 'off', pages]));
  if (now === before) return { pages: pages.length };
  const expiresAt = `${addDays(today, 60)}T00:00:00.000Z`;
  const entries = pages.map((p) => ({
    id: sha256(p.token),
    expiresAt,
    ...sealForLink(p.token, p.info, p.view),
  }));
  const [first = [], ...rest] = inParts(entries);
  for (const [i, part] of [first, ...rest].entries()) {
    const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/checks`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: part, ...(i === 0 ? {} : { add: true }) }),
    });
    if (res.status === 404) throw oldRelay('pages to check and pay invoices');
    if (!res.ok) {
      throw new SamError('CONFLICT', `The relay did not take the pages: ${String(res.status)}`);
    }
  }
  if (on) {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(SENT, now);
  } else {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(SENT);
  }
  return { pages: pages.length };
}

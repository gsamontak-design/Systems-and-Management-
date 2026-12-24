import type { Ctx } from '../crm/context.js';
import { getContact } from '../crm/contacts.js';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import { recordEvent } from '../events/events.js';
import { provePassword } from '../security/passkeys.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { listUsers, requirePermission, type User } from '../team/users.js';
import { businessDate, formatDate, needSettings, sendDocumentEmail } from './documents.js';
import { checkParagraphs } from './documentCodes.js';
import { getInvoice, invoiceLabel, listInvoices, payParagraphs, type Invoice } from './invoices.js';
import { accountFor, getPayDetails, lastFour, storePayDetails, type PayDetails, type PayDetailsInput } from './payDetails.js'; // prettier-ignore

/**
 * Changing where customers pay to. It is what a thief would change, so it asks the password
 * again, goes in the activity log, and every owner and admin hears of it at once.
 */
const inWords = (d: PayDetails): string =>
  [
    ...d.banks.map((b) => `${b.currency} account ending ${lastFour(b)}`),
    ...(d.upi === null ? [] : [`UPI ${d.upi.id}`]),
    ...(d.paypal === null ? [] : [`paypal.me/${d.paypal}`]),
  ].join(', ') || 'nothing';

/** Everyone who may change these details, so must hear when somebody did. */
const mustHear = (ctx: Ctx) =>
  listUsers(ctx).filter((u) => u.disabledAt === null && (u.role === 'owner' || u.role === 'admin'));

export function changePayDetails(
  ctx: Ctx,
  user: User,
  password: string,
  input: PayDetailsInput,
): { changed: boolean } {
  requirePermission(user, 'configure');
  provePassword(ctx, user, password, 'changing the ways to pay');
  return ctx.db.transaction(() => {
    const before = inWords(getPayDetails(ctx));
    if (!storePayDetails(ctx, user.id, input)) return { changed: false };
    const now = inWords(getPayDetails(ctx));
    audit(ctx, {
      action: 'pay_details.changed',
      summary: `Changed where customers pay to, from ${before} to ${now}`,
    });
    recordEvent(ctx, {
      type: 'pay_details.changed',
      anonymousId: 'sam',
      source: 'system',
      properties: { by: user.name, before, now },
    });
    return { changed: true };
  })();
}

/** Emails every owner and admin about the change. Gives the number told. */
export async function tellTeamOfPayChange(
  ctx: Ctx,
  transport: EmailTransport,
  by: string,
): Promise<number> {
  const settings = getSettings(ctx);
  if (settings === null) return 0;
  const lines = [
    `${by} changed where customers of ${settings.businessName} pay to.`,
    `It is now: ${inWords(getPayDetails(ctx))}.`,
    'If you did not expect this, open SAM now, look at Money > Ways to pay, and change your password.',
  ];
  let told = 0;
  for (const u of mustHear(ctx)) {
    const messageId = `${ctx.newId()}@sam.pay`;
    try {
      await transport.send({
        from: { name: settings.fromName, address: settings.fromEmail },
        to: u.email,
        subject: `The bank details of ${settings.businessName} were changed`,
        text: lines.join('\n\n'),
        html: `<!doctype html><html><body>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}</body></html>`,
        headers: { 'X-SAM-Message-Id': messageId },
        messageId,
      });
      told++;
    } catch {
      // The others must still hear; the notice in SAM is there for everyone.
    }
  }
  return told;
}

export interface OutdatedInvoice {
  id: string;
  label: string;
  contactId: string;
  name: string;
  email: string | null;
  sentOn: string;
  balanceCents: number;
  currency: string;
}

const account = (d: PayDetails, i: Invoice) => {
  const b = accountFor(d, i.currency);
  return b === null ? null : JSON.stringify([b.iban, b.accountNumber, b.branchCode]);
};
const toldKey = (ctx: Ctx, i: Invoice) => {
  const latest = ctx.db
    .prepare('SELECT id FROM pay_details ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .pluck()
    .get() as string;
  return `pay-change:${latest}:${i.id}`;
};

/** Open invoices that went out with an account customers should not pay to any more. */
export function outdatedInvoices(ctx: Ctx): OutdatedInvoice[] {
  const now = getPayDetails(ctx);
  return listInvoices(ctx, { status: 'open' }).flatMap((i) => {
    if (i.sentAt === null || i.contactId === null) return [];
    const then = account(getPayDetails(ctx, i.sentAt), i);
    if (then === null || then === account(now, i)) return [];
    const told = ctx.db
      .prepare('SELECT 1 FROM events WHERE idempotency_key = ?')
      .get(toldKey(ctx, i));
    if (told !== undefined) return [];
    const c = getContact(ctx, i.contactId);
    return [
      {
        id: i.id,
        label: invoiceLabel(i),
        contactId: c.id,
        name: [c.firstName, c.lastName].filter(Boolean).join(' ') || (c.email ?? 'Customer'),
        email: c.email,
        sentOn: formatDate(businessDate(ctx, new Date(i.sentAt))),
        balanceCents: i.balanceCents,
        currency: i.currency,
      },
    ];
  });
}

/** Tells the customers of these invoices, each once, where to pay now. */
export async function tellCustomersOfPayChange(
  ctx: Ctx,
  transport: EmailTransport,
  invoiceIds: string[],
): Promise<{ sent: number; problems: string[] }> {
  const { businessName } = needSettings(ctx);
  const problems: string[] = [];
  let sent = 0;
  for (const o of outdatedInvoices(ctx).filter((x) => invoiceIds.includes(x.id))) {
    const inv = getInvoice(ctx, o.id);
    try {
      await sendDocumentEmail(ctx, transport, {
        contactId: o.contactId,
        subject: `New payment details for invoice ${o.label} from ${businessName}`,
        intro: [
          'Hello,',
          `Our payment details have changed since we sent you invoice ${o.label}. Please pay it in one of the ways below, not to the account on the invoice you have.`,
        ],
        table: { text: '', html: '' },
        outro: [
          ...payParagraphs(ctx, inv),
          ...checkParagraphs(ctx, 'invoice', inv.id),
          'A message like this can be a trick, so please check: call us on a number you already had before you pay.',
        ],
      });
    } catch (error) {
      problems.push(`${o.label}: ${error instanceof Error ? error.message : 'not sent'}`);
      continue;
    }
    recordEvent(ctx, {
      type: 'invoice.pay_details_told',
      contactId: o.contactId,
      source: 'system',
      properties: { invoiceId: o.id, number: o.label },
      idempotencyKey: toldKey(ctx, inv),
    });
    sent++;
  }
  return { sent, problems };
}

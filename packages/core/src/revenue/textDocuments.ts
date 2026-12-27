import { sendSms, type SmsTransport } from '../channels/sms.js';
import { noteSentText } from '../channels/textInbox.js';
import type { Message } from '../channels/email.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { formatDate, needSettings } from './documents.js';
import { giveCode, payPageUrl } from './documentCodes.js';
import { eventProps, getInvoice, invoiceLabel, issueInvoice } from './invoices.js';
import { formatMoney } from './money.js';
import { quoteLabel, quoteLink, quoteSent, sendableQuote } from './quotes.js';

/** Quotes and invoices by text or WhatsApp: a few words and the link to open. */
export type TextVia = 'sms' | 'whatsapp';

async function text(
  ctx: Ctx,
  sms: SmsTransport,
  contactId: string,
  words: string,
  via: TextVia,
): Promise<Message> {
  const sent = await sendSms(ctx, sms, { contactId, text: words, kind: 'transactional', via });
  if (sent.status !== 'sent') {
    throw new SamError('CONFLICT', `The text was not sent: ${sent.statusReason ?? 'not allowed'}`);
  }
  noteSentText(ctx, sent);
  return sent;
}

/** Texts an invoice (issuing a draft first), or a reminder once it was sent before. */
export async function textInvoice(
  ctx: Ctx,
  sms: SmsTransport,
  id: string,
  via: TextVia = 'sms',
): Promise<Message> {
  const { businessName } = needSettings(ctx);
  const before = getInvoice(ctx, id);
  if (before.status === 'void' || before.status === 'paid') {
    throw new SamError('CONFLICT', `${invoiceLabel(before)} is ${before.status}`);
  }
  if (before.contactId === null) {
    throw new SamError('VALIDATION', 'The invoice has no contact to send it to');
  }
  // Together, so a draft stays one when there is no page to send.
  const { inv, url } = ctx.db.transaction(() => {
    const inv = issueInvoice(ctx, id);
    const url = payPageUrl(ctx, id) ?? inv.paymentLinkUrl;
    if (url === null) {
      throw new SamError(
        'CONFLICT',
        'There is no online page for this invoice yet. Connect Stripe, or switch on online pages for documents, or send it by email.',
      );
    }
    return { inv, url };
  })();
  const again = inv.sentAt !== null;
  const amount = formatMoney(inv.balanceCents, inv.currency);
  const due = formatDate(inv.dueDate ?? '');
  const words = again
    ? `${businessName}: a reminder that ${amount} for invoice ${invoiceLabel(inv)} ${inv.overdue ? 'was' : 'is'} due on ${due}. See and pay it here: ${url}`
    : `${businessName}: here is invoice ${invoiceLabel(inv)} for ${amount}, due on ${due}. See and pay it here: ${url}`;
  const message = await text(ctx, sms, before.contactId, words, via);
  const now = timestamp(ctx);
  ctx.db.prepare('UPDATE invoices SET sent_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  recordEvent(ctx, {
    type: again ? 'invoice.reminded' : 'invoice.sent',
    contactId: before.contactId,
    source: 'system',
    properties: { ...eventProps(inv), by: via },
  });
  return message;
}

/** Texts a quote with the link where the customer reads and answers it. */
export async function textQuote(
  ctx: Ctx,
  sms: SmsTransport,
  id: string,
  via: TextVia = 'sms',
): Promise<Message> {
  const { businessName } = needSettings(ctx);
  const q = sendableQuote(ctx, id);
  const url = quoteLink(ctx, q);
  if (url === null) {
    throw new SamError('CONFLICT', 'Connect your website relay first, so the quote has a page');
  }
  giveCode(ctx, 'quote', q.id);
  const words = `${businessName}: here is your quote ${quoteLabel(q)} (${q.title}) for ${formatMoney(q.totalCents, q.currency)}. Read and answer it here: ${url}`;
  const message = await text(ctx, sms, q.contactId, words, via);
  quoteSent(ctx, q);
  return message;
}

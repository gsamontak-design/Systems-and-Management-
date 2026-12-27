import { z } from 'zod';
import {
  askForCard,
  cancelRecurringInvoice,
  currencySetup,
  fetchExchangeRates,
  rateHistory,
  removeExchangeRate,
  setExchangeRate,
  setRatesAutoUpdate,
  createInvoice,
  createPaymentLink,
  createProduct,
  createQuote,
  createRecurringInvoice,
  decideQuote,
  decideQuoteApproval,
  getApprovalRule,
  deleteInvoice,
  deleteQuote,
  getInvoice,
  getQuote,
  getRecurringInvoice,
  invoiceFromQuote,
  invoiceLabel,
  issueInvoice,
  listInvoices,
  listOrders,
  listPayments,
  listProducts,
  listQuotes,
  listCardAgreements,
  listCardCharges,
  listRecurringInvoices,
  pauseRecurringInvoice,
  quoteLink,
  receivables,
  recordPayment,
  recurringRevenue,
  requestQuoteApproval,
  saveApprovalRule,
  relayCan,
  resumeRecurringInvoice,
  retryCardCharge,
  stopCardAgreement,
  stripeStatus,
  SamError,
  sendInvoice,
  sendPaymentReminder,
  sendQuote,
  updateInvoice,
  updateProduct,
  updateQuote,
  updateRecurringInvoice,
  voidInvoice,
  onlinePayView,
  preparePayLinks,
  productPicture,
  publishBookingPages,
  publishFormStates,
  publishDocumentPages,
  publishQuotePages,
  sendPayRequest,
  setOnlinePrice,
  textInvoice,
  textQuote,
  type EmailTransport,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, checked, goLive, obj, optStr, smsOf, str, type Operation } from '../opkit.js';

const id = z.string().min(1).max(100);
const invoiceFilter = z
  .object({
    status: z.enum(['draft', 'open', 'paid', 'void']).optional(),
    contactId: id.optional(),
    overdue: z.boolean().optional(),
    latest: z.number().int().min(1).optional(),
  })
  .strict();
const quoteFilter = z
  .object({
    status: z.enum(['draft', 'sent', 'accepted', 'declined', 'expired']).optional(),
    contactId: id.optional(),
    dealId: id.optional(),
    latest: z.number().int().min(1).optional(),
  })
  .strict();
const decision = z.enum(['accepted', 'declined']);
const viaOf = (a: Record<string, unknown>) =>
  checked(z.enum(['sms', 'whatsapp']).default('sms'), a.via, 'way to send');
const repeatStatus = z.enum(['active', 'paused', 'cancelled', 'ended']);

export function mailbox(options: AppOptions): EmailTransport {
  const email = options.channels?.email;
  if (email === undefined) {
    throw new SamError('CONFLICT', 'Connect your mailbox in Settings > Connections first');
  }
  return email;
}

/** Products, quotes, invoices, payments, card payment links and repeat invoices. */
export const moneyOps: Record<string, Operation> = {
  // ---- Products ----
  products: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      listProducts(c, {
        includeInactive: a.includeInactive === true,
        ...(typeof a.search === 'string' ? { search: a.search } : {}),
      }),
  },
  productPicture: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({ picture: productPicture(c, str(a, 'id')) }),
  },
  createProduct: { permission: 'write', run: (c, a) => createProduct(c, as(obj(a, 'product'))) },
  updateProduct: {
    permission: 'write',
    run: (c, a) => updateProduct(c, str(a, 'id'), as(obj(a, 'patch'))),
  },

  // ---- Quotes ----
  quotes: {
    permission: 'read',
    reads: true,
    run: (c, a) => listQuotes(c, as(checked(quoteFilter, a, 'quote filter'))),
  },
  quote: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const quote = getQuote(c, str(a, 'id'));
      const [order] = listOrders(c, { quoteId: quote.id });
      return { quote, link: quoteLink(c, quote), orderId: order?.id ?? null };
    },
  },
  createQuote: { permission: 'write', run: (c, a) => createQuote(c, as(obj(a, 'quote'))) },
  updateQuote: {
    permission: 'write',
    run: (c, a) => updateQuote(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteQuote: {
    permission: 'write',
    run: (c, a) => {
      deleteQuote(c, str(a, 'id'));
    },
  },
  sendQuote: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const message = await sendQuote(c, mailbox(options), str(a, 'id'));
      // Put its page online now; the publish job tries again if this fails.
      await goLive(c, (x) => publishQuotePages(x, options.fetch ?? globalThis.fetch));
      return message;
    },
  },
  textQuote: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const message = await textQuote(c, smsOf(options), str(a, 'id'), viaOf(a));
      await goLive(c, (x) => publishQuotePages(x, options.fetch ?? globalThis.fetch));
      return message;
    },
  },
  decideQuote: {
    permission: 'write',
    run: (c, a, { user }) => {
      const note = optStr(a, 'note');
      return decideQuote(c, str(a, 'id'), {
        decision: checked(decision, a.decision, 'decision'),
        by: user.name,
        ...(a.picks === undefined
          ? {}
          : { picks: checked(z.array(id).max(200), a.picks, 'choices') }),
        ...(note === undefined || note.trim() === '' ? {} : { note }),
      });
    },
  },
  invoiceFromQuote: { permission: 'write', run: (c, a) => invoiceFromQuote(c, str(a, 'id')) },
  /** The rule for which quotes need an admin's yes before they are sent. */
  approvalRule: { permission: 'read', reads: true, run: (c) => getApprovalRule(c) },
  saveApprovalRule: {
    permission: 'configure',
    run: (c, a) => saveApprovalRule(c, obj(a, 'rule')),
  },
  requestQuoteApproval: {
    permission: 'write',
    run: (c, a, { user }) => requestQuoteApproval(c, user, str(a, 'id')),
  },
  decideQuoteApproval: {
    permission: 'configure',
    run: (c, a, { user }) =>
      decideQuoteApproval(c, user, str(a, 'id'), {
        decision: checked(z.enum(['approved', 'rejected']), a.decision, 'decision'),
        note: optStr(a, 'note') ?? null,
      }),
  },

  // ---- Invoices ----
  invoices: {
    permission: 'read',
    reads: true,
    run: (c, a) => listInvoices(c, as(checked(invoiceFilter, a, 'invoice filter'))),
  },
  invoice: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const inv = getInvoice(c, str(a, 'id'));
      return { invoice: inv, payments: listPayments(c, inv.id) };
    },
  },
  receivables: { permission: 'read', reads: true, run: (c) => receivables(c) },
  createInvoice: { permission: 'write', run: (c, a) => createInvoice(c, as(obj(a, 'invoice'))) },
  updateInvoice: {
    permission: 'write',
    run: (c, a) => updateInvoice(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  issueInvoice: { permission: 'write', run: (c, a) => issueInvoice(c, str(a, 'id')) },
  sendInvoice: {
    permission: 'write',
    run: (c, a, { options }) => sendInvoice(c, mailbox(options), str(a, 'id')),
  },
  textInvoice: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const message = await textInvoice(c, smsOf(options), str(a, 'id'), viaOf(a));
      await goLive(c, (x) => publishDocumentPages(x, options.fetch ?? globalThis.fetch));
      return message;
    },
  },
  sendPaymentReminder: {
    permission: 'write',
    run: (c, a, { options }) => sendPaymentReminder(c, mailbox(options), str(a, 'id')),
  },
  voidInvoice: { permission: 'write', run: (c, a) => voidInvoice(c, str(a, 'id')) },
  deleteInvoice: {
    permission: 'write',
    run: (c, a) => {
      deleteInvoice(c, str(a, 'id'));
    },
  },
  recordPayment: {
    permission: 'write',
    run: (c, a) => recordPayment(c, str(a, 'id'), as(obj(a, 'payment'))),
  },
  createPaymentLink: {
    permission: 'write',
    run: (c, a, { options }) =>
      createPaymentLink(c, str(a, 'id'), options.fetch ?? globalThis.fetch),
  },

  // ---- Currencies and exchange rates ----
  currencies: { permission: 'read', reads: true, run: (c) => currencySetup(c) },
  rateHistory: {
    permission: 'read',
    reads: true,
    run: (c, a) => rateHistory(c, str(a, 'currency')),
  },
  setExchangeRate: {
    permission: 'configure',
    run: (c, a) => setExchangeRate(c, as(obj(a, 'rate'))),
  },
  removeExchangeRate: {
    permission: 'configure',
    run: (c, a) => {
      removeExchangeRate(c, str(a, 'currency'));
      return currencySetup(c);
    },
  },
  fetchExchangeRates: {
    permission: 'configure',
    run: (c, a, { options }) =>
      fetchExchangeRates(c, {
        extra: checked(z.array(z.string()).max(50).optional(), a.extra, 'currencies') ?? [],
        fetchImpl: options.fetch ?? globalThis.fetch,
      }),
  },
  setRatesAutoUpdate: {
    permission: 'configure',
    run: (c, a) => {
      setRatesAutoUpdate(c, bool(a, 'on'));
      return currencySetup(c);
    },
  },

  // ---- Repeat invoices ----
  recurringInvoices: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      items: listRecurringInvoices(
        c,
        a.status === undefined ? {} : { status: checked(repeatStatus, a.status, 'status') },
      ),
      revenue: recurringRevenue(c),
    }),
  },
  recurringInvoice: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const sub = getRecurringInvoice(c, str(a, 'id'));
      return {
        recurring: sub,
        invoices: listInvoices(c, { contactId: sub.contactId }).filter(
          (i) => i.subscriptionId === sub.id,
        ),
      };
    },
  },
  // ---- Paying on the website: a form, an event, a deposit for a booking ----
  onlinePay: { permission: 'read', reads: true, run: (c, a) => onlinePayView(c, a.target) },
  setOnlinePrice: {
    permission: 'write',
    run: async (c, a, { options }) => {
      setOnlinePrice(c, a.target, a.price);
      const fetchImpl = options.fetch ?? globalThis.fetch;
      await preparePayLinks(c, fetchImpl);
      await goLive(c, async (x) => {
        await publishFormStates(x, fetchImpl);
        await publishBookingPages(x, fetchImpl);
      });
      return onlinePayView(c, a.target);
    },
  },
  sendPayRequest: {
    permission: 'write',
    run: (c, a, { options }) => sendPayRequest(c, mailbox(options), str(a, 'id')),
  },
  /** Automatic card payments for one repeat invoice. */
  cardPayments: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const sub = getRecurringInvoice(c, str(a, 'recurringId'));
      const numbers = new Map(
        listInvoices(c, { contactId: sub.contactId }).map((i) => [i.id, invoiceLabel(i)]),
      );
      return {
        ready: stripeStatus(c).connected && relayCan(c, 'cards'),
        agreements: listCardAgreements(c, sub.id).slice(0, 10),
        charges: listCardCharges(c, sub.id).map((x) => ({
          ...x,
          number: numbers.get(x.invoiceId) ?? null,
        })),
      };
    },
  },
  askForCard: {
    permission: 'write',
    run: (c, a, { options }) =>
      askForCard(c, mailbox(options), as(obj(a, 'ask')), options.fetch ?? globalThis.fetch),
  },
  stopCardPayments: {
    permission: 'write',
    run: (c, a) => stopCardAgreement(c, str(a, 'id')),
  },
  retryCardCharge: {
    permission: 'write',
    run: (c, a, { options }) =>
      retryCardCharge(c, str(a, 'invoiceId'), options.fetch ?? globalThis.fetch),
  },
  createRecurringInvoice: {
    permission: 'write',
    run: (c, a) => createRecurringInvoice(c, as(obj(a, 'recurring'))),
  },
  updateRecurringInvoice: {
    permission: 'write',
    run: (c, a) => updateRecurringInvoice(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  pauseRecurringInvoice: {
    permission: 'write',
    run: (c, a) => pauseRecurringInvoice(c, str(a, 'id')),
  },
  resumeRecurringInvoice: {
    permission: 'write',
    run: (c, a) => resumeRecurringInvoice(c, str(a, 'id')),
  },
  cancelRecurringInvoice: {
    permission: 'write',
    run: (c, a) => cancelRecurringInvoice(c, str(a, 'id')),
  },
};

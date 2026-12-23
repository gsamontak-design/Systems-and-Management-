import {
  cancelOrder,
  createCreditNote,
  creditNotePdf,
  dealScore,
  deletePriceList,
  deleteTerritory,
  funnelReport,
  getDealSplit,
  getEntryRules,
  getOrder,
  invoiceOrder,
  invoicePdf,
  eInvoice,
  eInvoiceView,
  saveEInvoiceBuyer,
  saveEInvoiceSeller,
  listCreditNotes,
  listOrders,
  listPriceLists,
  listTerritories,
  orderFromQuote,
  orderTerritories,
  previewReapply,
  previewTerritory,
  priceFor,
  quotePdf,
  reapplyTerritories,
  retirePaymentLink,
  saveDealSplit,
  saveEntryRules,
  savePriceList,
  saveTerritory,
  setDelivered,
} from '@sam/core';
import { as, Download, num, obj, optStr, str, type Args, type Operation } from '../opkit.js';

const pdf =
  (make: typeof invoicePdf): Operation['run'] =>
  (c, a) => {
    const file = make(c, str(a, 'id'));
    return new Download(file.name, file.bytes);
  };
const unowned = (a: Args) => ({ unownedOnly: a.unownedOnly === true });

/** Price lists, credit notes, orders, PDFs, shared credit, territories, entry rules, funnel. */
export const salesOps: Record<string, Operation> = {
  // ---- Price lists ----
  priceLists: { permission: 'read', reads: true, run: (c) => listPriceLists(c) },
  savePriceList: {
    permission: 'configure',
    run: (c, a) => savePriceList(c, as(obj(a, 'priceList')), optStr(a, 'id')),
  },
  deletePriceList: {
    permission: 'configure',
    run: (c, a) => {
      deletePriceList(c, str(a, 'id'));
    },
  },
  /** What one line of a quote or invoice would cost this customer. */
  priceFor: { permission: 'read', reads: true, run: (c, a) => priceFor(c, as(a)) },

  // ---- Credit notes ----
  creditNotes: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const invoiceId = optStr(a, 'invoiceId');
      return listCreditNotes(c, invoiceId === undefined ? {} : { invoiceId });
    },
  },
  createCreditNote: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const note = createCreditNote(c, str(a, 'invoiceId'), as(obj(a, 'creditNote')));
      await retirePaymentLink(c, note.invoiceId, options.fetch ?? globalThis.fetch);
      return note;
    },
  },

  // ---- PDFs ----
  quotePdf: { permission: 'read', reads: true, run: pdf(quotePdf) },
  invoicePdf: { permission: 'read', reads: true, run: pdf(invoicePdf) },
  eInvoiceView: { permission: 'read', reads: true, run: (c, a) => eInvoiceView(c, str(a, 'id')) },
  eInvoice: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const file = eInvoice(c, str(a, 'id'), as(obj(a, 'ask')));
      return new Download(file.name, Buffer.from(file.text, 'utf8'));
    },
  },
  saveEInvoiceSeller: {
    permission: 'write',
    run: (c, a) => saveEInvoiceSeller(c, as(obj(a, 'details'))),
  },
  saveEInvoiceBuyer: {
    permission: 'write',
    run: (c, a) => saveEInvoiceBuyer(c, str(a, 'id'), as(obj(a, 'details'))),
  },
  creditNotePdf: { permission: 'read', reads: true, run: pdf(creditNotePdf) },

  // ---- Sales orders ----
  salesOrders: { permission: 'read', reads: true, run: (c) => listOrders(c) },
  salesOrder: { permission: 'read', reads: true, run: (c, a) => getOrder(c, str(a, 'id')) },
  orderFromQuote: { permission: 'write', run: (c, a) => orderFromQuote(c, str(a, 'id')) },
  setDelivered: {
    permission: 'write',
    run: (c, a) => setDelivered(c, str(a, 'id'), as(a.lines)),
  },
  cancelSalesOrder: { permission: 'write', run: (c, a) => cancelOrder(c, str(a, 'id')) },
  invoiceOrder: {
    permission: 'write',
    run: (c, a) =>
      invoiceOrder(c, str(a, 'id'), a.lines === undefined ? {} : { lines: as(a.lines) }),
  },

  // ---- Shared credit and score of a deal ----
  dealSplit: { permission: 'read', reads: true, run: (c, a) => getDealSplit(c, str(a, 'id')) },
  saveDealSplit: {
    permission: 'write',
    run: (c, a) => saveDealSplit(c, str(a, 'id'), as(a.shares)),
  },
  dealScore: { permission: 'read', reads: true, run: (c, a) => dealScore(c, str(a, 'id')) },

  // ---- Territories ----
  territories: { permission: 'manage_team', reads: true, run: (c) => listTerritories(c) },
  saveTerritory: {
    permission: 'manage_team',
    run: (c, a) => saveTerritory(c, as(obj(a, 'territory')), optStr(a, 'id')),
  },
  deleteTerritory: {
    permission: 'manage_team',
    run: (c, a) => {
      deleteTerritory(c, str(a, 'id'));
    },
  },
  orderTerritories: {
    permission: 'manage_team',
    run: (c, a) => orderTerritories(c, Array.isArray(a.ids) ? a.ids.map(String) : []),
  },
  previewTerritory: {
    permission: 'manage_team',
    reads: true,
    run: (c, a) => previewTerritory(c, as(obj(a, 'rules'))),
  },
  previewReapply: {
    permission: 'manage_team',
    reads: true,
    run: (c, a) => previewReapply(c, unowned(a)),
  },
  reapplyTerritories: {
    permission: 'manage_team',
    run: (c, a) => reapplyTerritories(c, { ...unowned(a), expected: num(a, 'expected') }),
  },

  // ---- What must be filled in ----
  entryRules: { permission: 'read', reads: true, run: (c) => getEntryRules(c) },
  saveEntryRules: { permission: 'configure', run: (c, a) => saveEntryRules(c, obj(a, 'rules')) },

  funnelReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => funnelReport(c, { steps: as(a.steps), period: as(obj(a, 'period')) }),
  },
};

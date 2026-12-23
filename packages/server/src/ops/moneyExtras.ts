import { z } from 'zod';
import {
  customerStatement,
  deleteQuoteTemplate,
  finishRefund,
  getLateFeeRule,
  getRenewal,
  invoiceStage,
  listLateFees,
  listQuoteTemplates,
  listRefunds,
  listRenewals,
  listStages,
  makeRenewalNow,
  productProfit,
  quoteFromTemplate,
  refundPayment,
  retirePaymentLink,
  saveLateFeeRule,
  saveQuoteAsTemplate,
  saveRenewal,
  saveStages,
  sendStatement,
  statementPdf,
  stockShortages,
  taxReport,
  taxReportCsv,
  type RenewalOwner,
  type StageOwner,
  type StatementOwner,
} from '@sam/core';
import { as, checked, Download, obj, str, type Args, type Operation } from '../opkit.js';
import { mailbox } from './money.js';

const id = z.string().min(1).max(100);
const stageOwner = (a: Args): StageOwner =>
  checked(
    z.union([z.object({ quoteId: id }).strict(), z.object({ orderId: id }).strict()]),
    obj(a, 'of'),
    'quote or order',
  );
const renewalOwner = (a: Args): RenewalOwner =>
  checked(
    z.union([z.object({ dealId: id }).strict(), z.object({ contractId: id }).strict()]),
    obj(a, 'of'),
    'deal or contract',
  );
const statementOwner = (a: Args): StatementOwner =>
  checked(
    z.union([z.object({ contactId: id }).strict(), z.object({ companyId: id }).strict()]),
    obj(a, 'of'),
    'customer',
  );
const period = (a: Args) => (a.period === undefined ? {} : obj(a, 'period'));

/** Stages, quote templates, tax and profit reports, statements, late fees, renewals, refunds. */
export const moneyExtraOps: Record<string, Operation> = {
  // ---- Payment stages ----
  paymentStages: { permission: 'read', reads: true, run: (c, a) => listStages(c, stageOwner(a)) },
  savePaymentStages: {
    permission: 'write',
    run: (c, a) => saveStages(c, stageOwner(a), as(a.stages)),
  },
  invoiceStage: { permission: 'write', run: (c, a) => invoiceStage(c, str(a, 'id')) },

  // ---- Quote templates ----
  quoteTemplates: { permission: 'read', reads: true, run: (c) => listQuoteTemplates(c) },
  saveQuoteAsTemplate: {
    permission: 'write',
    run: (c, a) => saveQuoteAsTemplate(c, str(a, 'id'), str(a, 'name')),
  },
  quoteFromTemplate: {
    permission: 'write',
    run: (c, a) => quoteFromTemplate(c, str(a, 'id'), as(obj(a, 'to'))),
  },
  deleteQuoteTemplate: {
    permission: 'write',
    run: (c, a) => {
      deleteQuoteTemplate(c, str(a, 'id'));
    },
  },

  // ---- Reports ----
  taxReport: { permission: 'read', reads: true, run: (c, a) => taxReport(c, as(period(a))) },
  taxReportCsv: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const file = taxReportCsv(c, as(period(a)));
      return new Download(file.name, Buffer.from(file.text, 'utf8'));
    },
  },
  productProfit: {
    permission: 'read',
    reads: true,
    run: (c, a) => productProfit(c, as(period(a))),
  },

  // ---- Stock an invoice would take below zero ----
  stockShortages: {
    permission: 'read',
    reads: true,
    run: (c, a) => stockShortages(c, str(a, 'id')),
  },

  // ---- Customer statements ----
  customerStatement: {
    permission: 'read',
    reads: true,
    run: (c, a) => customerStatement(c, statementOwner(a), as(period(a))),
  },
  statementPdf: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const file = statementPdf(c, statementOwner(a), as(period(a)));
      return new Download(file.name, file.bytes);
    },
  },
  sendStatement: {
    permission: 'write',
    run: (c, a, { options }) =>
      sendStatement(c, mailbox(options), statementOwner(a), {
        contactId: str(a, 'contactId'),
        period: as(period(a)),
      }),
  },

  // ---- Late fees ----
  lateFeeRule: { permission: 'read', reads: true, run: (c) => getLateFeeRule(c) },
  saveLateFeeRule: {
    permission: 'configure',
    run: (c, a) => saveLateFeeRule(c, as(obj(a, 'rule'))),
  },
  lateFees: { permission: 'read', reads: true, run: (c, a) => listLateFees(c, str(a, 'id')) },

  // ---- Repeat and renewal deals ----
  renewals: { permission: 'read', reads: true, run: (c) => listRenewals(c) },
  renewal: { permission: 'read', reads: true, run: (c, a) => getRenewal(c, renewalOwner(a)) },
  saveRenewal: {
    permission: 'write',
    run: (c, a) =>
      saveRenewal(c, renewalOwner(a), a.renewal === null ? null : as(obj(a, 'renewal'))),
  },
  makeRenewalNow: { permission: 'write', run: (c, a) => makeRenewalNow(c, str(a, 'id')) },

  // ---- Refunds: only here, for a signed-in admin or owner. Never a tool for the AI or MCP. ----
  refunds: { permission: 'read', reads: true, run: (c, a) => listRefunds(c, str(a, 'id')) },
  refundPayment: {
    permission: 'configure',
    run: async (c, a, { user, options }) => {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      const refund = await refundPayment(c, user, as(obj(a, 'refund')), fetchImpl);
      await retirePaymentLink(c, str(a, 'id'), fetchImpl);
      return refund;
    },
  },
  finishRefund: {
    permission: 'configure',
    run: (c, a, { user, options }) =>
      finishRefund(c, user, str(a, 'id'), options.fetch ?? globalThis.fetch),
  },
};

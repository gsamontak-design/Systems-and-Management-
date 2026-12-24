import { z } from 'zod';
import {
  accountingExport,
  accountingPreview,
  accountingSetup,
  addBankFile,
  bankHistory,
  bankProposals,
  changePayDetails,
  contractIncome,
  contractPauses,
  endContractPause,
  checkOf,
  documentPagesOn,
  getInvoice,
  getPayDetails,
  outdatedInvoices,
  listInvoices,
  listWithdrawals,
  markAccountingSent,
  pauseContract,
  payPageUrl,
  payWays,
  publishDocumentPages,
  publishWithdrawPage,
  recordBankLines,
  relayCan,
  removeBankFile,
  SamError,
  saveAccountingSetup,
  saveWithdrawSettings,
  setBankLineAside,
  setDocumentPages,
  setWithdrawalDone,
  tellContractPause,
  tellCustomersOfPayChange,
  tellTeamOfPayChange,
  undoBankLine,
  unmarkAccountingSent,
  withdrawSettings,
  withdrawUrl,
  writeZip,
  type PeriodInput,
} from '@sam/core';
import {
  as,
  bool,
  checked,
  Download,
  goLive,
  obj,
  str,
  type Args,
  type Operation,
} from '../opkit.js';
import { mailbox } from './money.js';

const bankLines = z
  .array(
    z
      .object({
        lineId: z.string(),
        parts: z
          .array(z.object({ invoiceId: z.string(), cents: z.number().int() }).strict())
          .max(50),
      })
      .strict(),
  )
  .max(2000);

const period = (a: Args): PeriodInput => (a.period === undefined ? {} : as(obj(a, 'period')));

/** Getting paid straight into the business's own account. */
export const gettingPaidOps: Record<string, Operation> = {
  payDetails: {
    permission: 'configure',
    reads: true,
    run: (c) => ({
      details: getPayDetails(c),
      pagesOn: documentPagesOn(c),
      relayReady: relayCan(c, 'checks'),
      outdated: outdatedInvoices(c),
    }),
  },
  savePayDetails: {
    permission: 'configure',
    run: async (c, a, { user, options }) => {
      const done = changePayDetails(c, user, str(a, 'password'), as(obj(a, 'details')));
      const email = options.channels?.email;
      const told =
        done.changed && email !== undefined ? await tellTeamOfPayChange(c, email, user.name) : 0;
      if (done.changed) await goLive(c, (x) => publishDocumentPages(x, options.fetch));
      return { ...done, told };
    },
  },
  setDocumentPages: {
    permission: 'configure',
    run: async (c, a, { user, options }) => {
      if (user.role !== 'owner') {
        throw new SamError('FORBIDDEN', 'Only the owner can switch these pages on or off');
      }
      setDocumentPages(c, bool(a, 'on'));
      return { live: await goLive(c, (x) => publishDocumentPages(x, options.fetch)) };
    },
  },
  tellPayChange: {
    permission: 'write',
    run: (c, a, { options }) =>
      tellCustomersOfPayChange(
        c,
        mailbox(options),
        checked(z.array(z.string()).max(1000), a.invoiceIds, 'invoices'),
      ),
  },
  /** How one invoice can be paid, for its screen. */
  invoicePayWays: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const inv = getInvoice(c, str(a, 'id'));
      return {
        ways: payWays(c, inv),
        page: inv.status === 'open' ? payPageUrl(c, inv.id) : null,
        check: checkOf(c, 'invoice', inv.id),
      };
    },
  },

  // ---- The bank's own file ----
  bankFiles: {
    permission: 'write',
    reads: true,
    run: (c) => ({
      waiting: bankProposals(c),
      ...bankHistory(c),
      open: listInvoices(c, { status: 'open' }).map((i) => ({
        id: i.id,
        number: i.number,
        currency: i.currency,
        balanceCents: i.balanceCents,
      })),
    }),
  },
  addBankFile: {
    permission: 'write',
    run: (c, a, { user }) =>
      addBankFile(c, user.id, {
        name: str(a, 'name'),
        data: str(a, 'data'),
        layout: a.layout,
        askAgain: a.askAgain === true,
      }),
  },
  recordBankLines: {
    permission: 'write',
    run: (c, a) => recordBankLines(c, checked(bankLines, a.lines, 'payments')),
  },
  undoBankLine: {
    permission: 'write',
    run: (c, a) => {
      undoBankLine(c, str(a, 'id'));
    },
  },
  setBankLineAside: {
    permission: 'write',
    run: (c, a) => {
      setBankLineAside(c, str(a, 'id'));
    },
  },
  removeBankFile: {
    permission: 'write',
    run: (c, a) => {
      removeBankFile(c, str(a, 'id'));
    },
  },

  // ---- Files for an accounting program ----
  accounting: {
    permission: 'write',
    reads: true,
    run: (c, a) => ({
      setup: accountingSetup(c, str(a, 'program')),
      preview: accountingPreview(c, str(a, 'program'), period(a)),
    }),
  },
  saveAccountingSetup: {
    permission: 'write',
    run: (c, a) => saveAccountingSetup(c, str(a, 'program'), a.setup),
  },
  accountingFiles: {
    permission: 'write',
    reads: true,
    run: (c, a) => {
      const { name, files } = accountingExport(c, str(a, 'program'), period(a));
      const parts: Record<string, Buffer> = {};
      for (const [n, text] of Object.entries(files)) parts[n] = Buffer.from(text, 'utf8');
      return new Download(`${name}.zip`, writeZip(parts));
    },
  },
  markAccountingSent: {
    permission: 'write',
    run: (c, a) => markAccountingSent(c, str(a, 'program'), period(a), a.records),
  },
  unmarkAccountingSent: {
    permission: 'write',
    run: (c, a) => unmarkAccountingSent(c, str(a, 'program'), period(a)),
  },

  // ---- Pausing a service contract, and what contracts bring in ----
  contractPauses: {
    permission: 'read',
    reads: true,
    run: (c, a) => contractPauses(c, str(a, 'contractId')),
  },
  pauseContract: {
    permission: 'write',
    run: (c, a) => pauseContract(c, str(a, 'contractId'), a.pause),
  },
  endContractPause: {
    permission: 'write',
    run: (c, a) => {
      endContractPause(c, str(a, 'id'));
    },
  },
  tellContractPause: {
    permission: 'write',
    run: (c, a, { options }) => tellContractPause(c, mailbox(options), str(a, 'id')),
  },
  contractIncome: { permission: 'read', reads: true, run: (c) => contractIncome(c) },

  // ---- "Withdraw from contract here" ----
  withdrawals: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      settings: withdrawSettings(c),
      url: withdrawUrl(c),
      relayReady: relayCan(c, 'withdraw'),
      items: listWithdrawals(c),
    }),
  },
  saveWithdrawSettings: {
    permission: 'configure',
    run: async (c, a, { user, options }) => {
      saveWithdrawSettings(c, user, a.settings);
      return { live: await goLive(c, (x) => publishWithdrawPage(x, options.fetch)) };
    },
  },
  setWithdrawalDone: {
    permission: 'write',
    run: (c, a, { user }) => {
      setWithdrawalDone(c, user, str(a, 'id'), bool(a, 'done'));
    },
  },
};

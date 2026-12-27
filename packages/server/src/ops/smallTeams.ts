import {
  askHelper,
  branchOf,
  branchReport,
  bulkMailbox,
  coachCall,
  defaultCurrency,
  emailHelper,
  findCompanyByDomain,
  findCompanyByName,
  getSmsAccount,
  jobHelper,
  listBranches,
  listUsers,
  publishHelperJobs,
  readCard,
  relayCan,
  saveBranch,
  saveUsTextFacts,
  setBranch,
  setBulkMailbox,
  takeHelperOff,
  usContacts,
  usTextAnswers,
  usTextFacts,
  usTextState,
  wonAndLostCalls,
  type BranchThing,
} from '@sam/core';
import { as, goLive, modelOf, num, obj, optStr, str, type Operation } from '../opkit.js';
import { readersOf } from '../readers.js';
import { mailbox } from './money.js';

const fetchOf = (o: { fetch?: typeof fetch }) => o.fetch ?? globalThis.fetch;

/** Helpers from outside, several places, card scans, call tips, bulk email, US texts. */
export const smallTeamOps: Record<string, Operation> = {
  // ---- A visit done by someone outside ----
  jobHelper: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      helper: jobHelper(c, str(a, 'id')),
      relayCan: relayCan(c, 'helpers'),
      currency: defaultCurrency(c),
    }),
  },
  askHelper: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const id = str(a, 'id');
      const h = askHelper(c, id, { supplierId: str(a, 'supplierId'), amount: num(a, 'amount') });
      const live = await goLive(c, (x) => publishHelperJobs(x, fetchOf(options)));
      return { ...h, live };
    },
  },
  emailHelper: {
    permission: 'send',
    run: (c, a, { options }) => emailHelper(c, mailbox(options), str(a, 'id')),
  },
  takeHelperOff: {
    permission: 'write',
    run: async (c, a, { options }) => {
      takeHelperOff(c, str(a, 'id'));
      await goLive(c, (x) => publishHelperJobs(x, fetchOf(options)));
    },
  },

  // ---- Places ----
  branches: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      branches: listBranches(c),
      people: listUsers(c)
        .filter((u) => u.disabledAt === null)
        .map((u) => ({ id: u.id, name: u.name })),
    }),
  },
  saveBranch: {
    permission: 'configure',
    run: (c, a) => saveBranch(c, obj(a, 'branch'), optStr(a, 'id') ?? null),
  },
  branchOf: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({ branchId: branchOf(c, as(str(a, 'kind')), str(a, 'id')) }),
  },
  setBranch: {
    permission: 'write',
    run: (c, a) => {
      setBranch(c, str(a, 'kind') as BranchThing, str(a, 'id'), optStr(a, 'branchId') ?? null);
    },
  },
  branchReport: {
    permission: 'read',
    reads: true,
    run: (c, a) => branchReport(c, str(a, 'from'), str(a, 'until')),
  },

  // ---- A business card ----
  readCard: {
    permission: 'write',
    reads: true,
    run: async (c, a, { options }) => {
      const card = await readCard(
        { name: str(a, 'name'), data: str(a, 'data') },
        readersOf(options),
      );
      // A company SAM knows is used again, not made twice.
      const known =
        (card.website === '' ? null : (findCompanyByDomain(c, card.website)?.id ?? null)) ??
        (card.company === '' ? null : findCompanyByName(c, card.company));
      return { ...card, companyId: known };
    },
  },

  // ---- Calls ----
  coachCall: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => coachCall(c, modelOf(options), str(a, 'id')),
  },
  wonAndLostCalls: { permission: 'read', reads: true, run: (c) => wonAndLostCalls(c) },

  // ---- Marketing email through a mail service ----
  bulkMailbox: { permission: 'configure', reads: true, run: (c) => bulkMailbox(c) },
  setBulkMailbox: {
    permission: 'configure',
    run: (c, a) => {
      setBulkMailbox(c, optStr(a, 'id') ?? null);
      return bulkMailbox(c);
    },
  },

  // ---- Texting people in the US ----
  usTexts: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      connected: getSmsAccount(c) !== null,
      facts: usTextFacts(c),
      answers: usTextAnswers(c),
      ...usContacts(c),
    }),
  },
  saveUsTextFacts: {
    permission: 'configure',
    run: (c, a) => saveUsTextFacts(c, obj(a, 'facts')),
  },
  checkUsTexts: {
    permission: 'configure',
    run: (c, _a, { options }) => usTextState(c, fetchOf(options)),
  },
};

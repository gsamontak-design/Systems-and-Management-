import {
  checkAccount,
  decideMailWarning,
  exportReceipts,
  lastPlugTest,
  listAccountChecks,
  listMailWarnings,
  listReceipts,
  listSealed,
  nothingLeaves,
  onANetwork,
  pullThePlug,
  receiptState,
  SamError,
  sealClient,
  setNothingLeaves,
  unsealClient,
  whatLeft,
  type User,
} from '@sam/core';
import { as, bool, Download, modelOf, obj, optStr, str, type Operation } from '../opkit.js';

const onlyOwner = (user: User) => {
  if (user.role !== 'owner') throw new SamError('FORBIDDEN', 'Only the owner can see this');
};

/** Proof for what SAM promises: what left this computer, and what never may. */
export const trustOps: Record<string, Operation> = {
  whatLeft: {
    permission: 'configure',
    reads: true,
    run: (c, a, { user }) => ({
      ...whatLeft(c, optStr(a, 'day')),
      nothingForAi: nothingLeaves(c),
      owner: user.role === 'owner',
    }),
  },
  setNothingLeaves: {
    permission: 'configure',
    run: (c, a, { user }) => setNothingLeaves(c, user, bool(a, 'on')),
  },
  /** Before the test: is this computer still on a network, and how did the last one go? */
  plugState: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => ({
      network: onANetwork(),
      ai: options.model !== undefined && options.model !== null,
      last: lastPlugTest(c),
    }),
  },
  pullThePlug: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options, progress, signal, whole }) =>
      pullThePlug(whole ?? c, modelOf(options), {
        ...(progress === undefined ? {} : { onJob: progress }),
        ...(signal === undefined ? {} : { signal }),
      }),
  },
  /** What the AI did and who agreed: only for the owner, since it names every customer. */
  aiReceipts: {
    permission: 'manage_team',
    reads: true,
    run: (c, a, { user }) => {
      onlyOwner(user);
      return { lines: listReceipts(c, as(obj(a, 'period'))), state: receiptState(c) };
    },
  },
  exportAiReceipts: {
    permission: 'manage_team',
    run: (c, a, { user }) => {
      onlyOwner(user);
      return new Download('ai-receipts.zip', exportReceipts(c, as(obj(a, 'period'))));
    },
  },

  // ---- Payment shield ----
  paymentChecks: {
    permission: 'configure',
    reads: true,
    run: (c) => ({ accounts: listAccountChecks(c), mails: listMailWarnings(c) }),
  },
  checkAccount: {
    permission: 'configure',
    run: (c, a, { user }) => checkAccount(c, user, str(a, 'id'), obj(a, 'check')),
  },
  decideMailWarning: {
    permission: 'write',
    run: (c, a, { user }) =>
      decideMailWarning(c, user.name, str(a, 'id'), bool(a, 'fraud') ? 'fraud' : 'fine'),
  },
  sealedClients: {
    permission: 'manage_team',
    reads: true,
    run: (c, _a, { user }) => listSealed(c, user),
  },
  sealClient: {
    permission: 'manage_team',
    run: (c, a, { user }) => sealClient(c, user, obj(a, 'client')),
  },
  unsealClient: {
    permission: 'manage_team',
    run: (c, a, { user }) => {
      unsealClient(c, user, str(a, 'id'));
    },
  },
};

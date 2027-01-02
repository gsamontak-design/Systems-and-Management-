import {
  lastPlugTest,
  listSealed,
  nothingLeaves,
  onANetwork,
  pullThePlug,
  sealClient,
  setNothingLeaves,
  unsealClient,
  whatLeft,
} from '@sam/core';
import { bool, modelOf, obj, optStr, str, type Operation } from '../opkit.js';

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

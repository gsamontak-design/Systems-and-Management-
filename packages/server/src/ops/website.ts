import {
  blockSender,
  decideHeldEntry,
  getReviewSettings,
  listBlockedSenders,
  listHeldEntries,
  listReviewRequests,
  saveReviewSettings,
  unblockSender,
  websiteTracking,
} from '@sam/core';
import { bool, obj, str, type Operation } from '../opkit.js';

/** Website extras: form entries waiting for a person, blocked senders, visits and reviews. */
export const websiteOps: Record<string, Operation> = {
  heldEntries: { permission: 'read', reads: true, run: (c) => listHeldEntries(c) },
  decideHeldEntry: {
    permission: 'write',
    run: (c, a) => {
      decideHeldEntry(c, str(a, 'id'), bool(a, 'add'));
    },
  },
  blockedSenders: { permission: 'read', reads: true, run: (c) => listBlockedSenders(c) },
  blockSender: { permission: 'write', run: (c, a) => blockSender(c, a.address) },
  unblockSender: {
    permission: 'write',
    run: (c, a) => {
      unblockSender(c, str(a, 'address'));
    },
  },
  websiteTracking: { permission: 'read', reads: true, run: (c) => websiteTracking(c) },
  reviewRequests: {
    permission: 'read',
    reads: true,
    run: (c) => ({ settings: getReviewSettings(c), asked: listReviewRequests(c) }),
  },
  saveReviewSettings: {
    permission: 'configure',
    run: (c, a) => saveReviewSettings(c, obj(a, 'settings')),
  },
};

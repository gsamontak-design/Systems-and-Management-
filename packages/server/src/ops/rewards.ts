import {
  addReferral,
  adjustPoints,
  contactPoints,
  createPartner,
  listPartners,
  loyaltyOverview,
  partnerDetails,
  pointsForInvoice,
  recordPayout,
  removeReferral,
  saveLoyaltySettings,
  spendPoints,
  updatePartner,
} from '@sam/core';
import { as, num, obj, str, type Operation } from '../opkit.js';

/** Loyalty points, and partners who bring people in. */
export const rewardOps: Record<string, Operation> = {
  loyalty: { permission: 'read', reads: true, run: (c) => loyaltyOverview(c) },
  saveLoyalty: {
    permission: 'configure',
    run: (c, a, { user }) => saveLoyaltySettings(c, user, as(obj(a, 'settings'))),
  },
  contactPoints: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactPoints(c, str(a, 'contactId')),
  },
  adjustPoints: {
    permission: 'write',
    run: (c, a) => {
      adjustPoints(c, str(a, 'contactId'), as(obj(a, 'change')));
    },
  },
  invoicePoints: {
    permission: 'read',
    reads: true,
    run: (c, a) => pointsForInvoice(c, str(a, 'invoiceId')),
  },
  spendPoints: {
    permission: 'write',
    run: (c, a) => spendPoints(c, str(a, 'invoiceId'), num(a, 'points')),
  },

  partners: { permission: 'read', reads: true, run: (c) => listPartners(c) },
  partner: { permission: 'read', reads: true, run: (c, a) => partnerDetails(c, str(a, 'id')) },
  createPartner: { permission: 'write', run: (c, a) => createPartner(c, as(obj(a, 'partner'))) },
  updatePartner: {
    permission: 'write',
    run: (c, a) => updatePartner(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  addReferral: {
    permission: 'write',
    run: (c, a) => {
      addReferral(c, str(a, 'partnerId'), str(a, 'contactId'));
    },
  },
  removeReferral: {
    permission: 'write',
    run: (c, a) => {
      removeReferral(c, str(a, 'contactId'));
    },
  },
  recordPayout: {
    permission: 'write',
    run: (c, a) => recordPayout(c, str(a, 'id'), as(obj(a, 'payout'))),
  },
};

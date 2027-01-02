import {
  acceptPartner,
  acceptPartnerOrder,
  declinePartnerOrder,
  invitePartner,
  joinPartner,
  partnerDeliveryArrived,
  partnerWork,
  readPartnerCode,
  stopPartner,
} from '@sam/core';
import { obj, str, type Operation } from '../opkit.js';

/** Orders, deliveries and bills from one SAM to another (core/revenue/partners.ts). */
export const partnerOps: Record<string, Operation> = {
  partnerWork: { permission: 'read', reads: true, run: (c) => partnerWork(c) },
  readPartnerCode: {
    permission: 'configure',
    reads: true,
    run: (_c, a) => ({ name: readPartnerCode(str(a, 'code')).name }),
  },
  invitePartner: { permission: 'configure', run: (c, a) => invitePartner(c, obj(a, 'firm')) },
  joinPartner: { permission: 'configure', run: (c, a) => joinPartner(c, obj(a, 'firm')) },
  acceptPartner: { permission: 'configure', run: (c, a) => acceptPartner(c, str(a, 'id')) },
  stopPartner: { permission: 'configure', run: (c, a) => stopPartner(c, str(a, 'id')) },
  acceptPartnerOrder: {
    permission: 'write',
    run: (c, a) => acceptPartnerOrder(c, str(a, 'id')),
  },
  declinePartnerOrder: {
    permission: 'write',
    run: (c, a) => {
      declinePartnerOrder(c, str(a, 'id'));
    },
  },
  partnerDeliveryArrived: {
    permission: 'write',
    run: (c, a) => partnerDeliveryArrived(c, str(a, 'id')),
  },
};

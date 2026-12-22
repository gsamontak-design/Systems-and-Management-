import {
  addEtsyFile,
  basketCounts,
  connectShop,
  disconnectShop,
  listShopOrders,
  listShops,
  setBasketEmail,
  syncShop,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, obj, optStr, str, type Operation } from '../opkit.js';

const net = (options: AppOptions) => (options.fetch === undefined ? {} : { fetch: options.fetch });

/** The business's online shops, and what came in from them. */
export const shopOps: Record<string, Operation> = {
  shops: {
    permission: 'read',
    reads: true,
    run: (c) =>
      listShops(c).map((s) => ({ ...s, baskets: s.tellsBaskets ? basketCounts(c, s.id) : null })),
  },
  shopOrders: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const contactId = optStr(a, 'contactId');
      return listShopOrders(c, contactId === undefined ? {} : { contactId });
    },
  },
  connectShop: {
    permission: 'configure',
    run: (c, a, { options }) => connectShop(c, str(a, 'kind'), obj(a, 'keys'), net(options)),
  },
  syncShop: {
    permission: 'configure',
    run: (c, a, { options }) => syncShop(c, str(a, 'id'), net(options)),
  },
  disconnectShop: { permission: 'configure', run: (c, a) => disconnectShop(c, str(a, 'id')) },
  setBasketEmail: {
    permission: 'configure',
    run: (c, a) => setBasketEmail(c, str(a, 'id'), as(obj(a, 'email'))),
  },
  addEtsyFile: { permission: 'configure', run: (c, a) => addEtsyFile(c, str(a, 'csv')) },
};

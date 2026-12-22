import { z } from 'zod';
import { SamError } from '../errors.js';
import { publicFetch } from '../security/publicFetch.js';
import {
  shopCents,
  SHOP_TIMEOUT_MS,
  textOrNull,
  type OpenShop,
  type ShopDeps,
  type ShopPerson,
} from './shop.js';

/**
 * WooCommerce, through the REST API of the owner's own website, with a key made there
 * ("Read" is enough). WooCommerce itself keeps no answer to "may we email you offers", and no
 * list of baskets left behind, so SAM takes neither from it.
 */
export const wooKeys = z
  .object({
    address: z
      .string()
      .trim()
      .max(500)
      .transform((v) => wooAddress(v) ?? '')
      .refine((v) => v !== '', 'must be your shop’s website, starting with https://'),
    key: z
      .string()
      .trim()
      .regex(/^ck_\w{20,80}$/, 'paste the consumer key that starts with ck_'),
    secret: z
      .string()
      .trim()
      .regex(/^cs_\w{20,80}$/, 'paste the consumer secret that starts with cs_'),
  })
  .strict();
export type WooKeys = z.output<typeof wooKeys>;

/** The shop's website without what comes after it, or null. Only https: the keys travel along. */
export function wooAddress(typed: string): string | null {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
    if (u.protocol !== 'https:' || u.username !== '' || !u.hostname.includes('.')) return null;
    return `${u.host}${u.pathname.replace(/\/(?:wp-admin|wp-json|shop)?(?:\/.*)?$/, '')}`;
  } catch {
    return null;
  }
}

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (typeof v === 'object' && v !== null ? (v as Row) : {});
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(row) : []);
/** WooCommerce leaves the zone off its "_gmt" times. */
const utc = (v: unknown): string | null => {
  const written = textOrNull(v);
  const at =
    written === null
      ? NaN
      : Date.parse(/Z$|[+-]\d\d:\d\d$/.test(written) ? written : `${written}Z`);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
};
const PER_PAGE = 100;

export function openWooCommerce(keys: WooKeys, deps: ShopDeps = {}): OpenShop {
  const sign = `Basic ${Buffer.from(`${keys.key}:${keys.secret}`).toString('base64')}`;

  async function get(path: string, params: Record<string, string> = {}): Promise<unknown> {
    const url = new URL(`https://${keys.address}/wp-json/wc/v3/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await publicFetch(
        url,
        {
          headers: { Authorization: sign, Accept: 'application/json' },
          signal: AbortSignal.timeout(SHOP_TIMEOUT_MS),
        },
        deps,
      );
    } catch (cause) {
      if (cause instanceof SamError) throw cause;
      throw new SamError('CONFLICT', `${keys.address} could not be reached`, { cause });
    }
    if (res.status === 401 || res.status === 403) {
      throw new SamError(
        'VALIDATION',
        'Your shop does not accept these keys. Make a new key with “Read” rights and paste both parts.',
      );
    }
    if (res.status === 404) {
      throw new SamError(
        'VALIDATION',
        `No WooCommerce was found at ${keys.address}. In WordPress, Settings > Permalinks must not be “Plain”.`,
      );
    }
    if (!res.ok) {
      const moved = res.status >= 300 && res.status < 400;
      throw new SamError(
        'CONFLICT',
        moved
          ? `${keys.address} sends visitors on to another address. Use that one.`
          : `Your shop answered ${String(res.status)}`,
      );
    }
    try {
      return await res.json();
    } catch (cause) {
      throw new SamError('CONFLICT', 'Your shop sent something SAM can’t read', { cause });
    }
  }

  async function* pages(path: string, params: Record<string, string>): AsyncGenerator<Row[]> {
    for (let page = 1; ; page++) {
      const list = rows(
        await get(path, { per_page: String(PER_PAGE), page: String(page), ...params }),
      );
      yield list;
      if (list.length < PER_PAGE) return;
    }
  }
  const changed = (since: string | null): Record<string, string> =>
    since === null ? {} : { modified_after: since.slice(0, 19), dates_are_gmt: 'true' };

  const person = (c: Row, email = c.email): ShopPerson => ({
    email: textOrNull(email),
    firstName: textOrNull(c.first_name),
    lastName: textOrNull(c.last_name),
    phone: textOrNull(c.phone),
    marketing: null,
  });

  return {
    about: async () => ({
      name: keys.address,
      currency: textOrNull(row(await get('data/currencies/current')).code) ?? '',
    }),
    // Customers have no "changed since", so the newest come first until known ones start.
    people: async function* (since) {
      for await (const page of pages('customers', { orderby: 'registered_date', order: 'desc' })) {
        const fresh = page.filter(
          (c) => since === null || (utc(c.date_created_gmt) ?? '') >= since,
        );
        yield fresh.map((c) => {
          const own = person(c);
          return { ...own, phone: textOrNull(row(c.billing).phone) };
        });
        if (fresh.length < page.length) return;
      }
    },
    // shortcut: a product with choices comes in once, at the price WooCommerce shows for it.
    products: async function* (since) {
      const list = pages('products', {
        status: 'publish',
        orderby: 'id',
        order: 'asc',
        ...changed(since),
      });
      for await (const page of list) {
        yield page.map((p) => ({
          externalId: String(p.id),
          name: textOrNull(p.name) ?? `Product ${String(p.id)}`,
          sku: textOrNull(p.sku),
          priceCents: shopCents(p.price),
        }));
      }
    },
    orders: async function* (since) {
      for await (const page of pages('orders', {
        orderby: 'id',
        order: 'asc',
        ...changed(since),
      })) {
        yield page.flatMap((o) => {
          const totalCents = shopCents(o.total);
          const orderedAt = utc(o.date_created_gmt);
          // A basket still being filled in at the checkout is no order.
          if (o.status === 'checkout-draft' || o.status === 'trash' || orderedAt === null)
            return [];
          const refundedCents = rows(o.refunds).reduce((sum, r) => sum + shopCents(r.total), 0);
          return [
            {
              externalId: String(o.id),
              number: `#${String(o.number)}`,
              person: person(row(o.billing)),
              currency: String(o.currency),
              totalCents,
              paidCents: o.date_paid_gmt == null ? 0 : totalCents,
              refundedCents: Math.min(refundedCents, o.date_paid_gmt == null ? 0 : totalCents),
              cancelled: o.status === 'cancelled' || o.status === 'failed',
              items: rows(o.line_items).map((i) => ({
                name: textOrNull(i.name) ?? 'Item',
                quantity: Number(i.quantity) || 1,
              })),
              orderedAt,
              paidAt: utc(o.date_paid_gmt),
            },
          ];
        });
      }
    },
  };
}

import { z } from 'zod';
import { SamError } from '../errors.js';
import { shopifyAddress } from './shopifyAddress.js';
import {
  shopCents,
  SHOP_TIMEOUT_MS,
  textOrNull,
  type OpenShop,
  type ShopDeps,
  type ShopItem,
  type ShopPerson,
} from './shop.js';

/**
 * Shopify, through its Admin API (GraphQL). The owner makes an app for their own shop in
 * Shopify's Dev Dashboard and gives SAM its Client ID and secret; SAM swaps them for a key that
 * works for a day. Shops with an older app made in the shop's own admin have a lasting key
 * (shpat_...), which works too. SAM only ever reads.
 */
const VERSION = '2026-10';
export const SHOPIFY_SCOPES = 'read_customers, read_orders, read_products';

export const shopifyKeys = z
  .object({
    address: z
      .string()
      .transform((v) => shopifyAddress(v) ?? '')
      .refine((v) => v !== '', 'must be your shop’s address, like your-shop.myshopify.com'),
    clientId: z.string().trim().max(200).optional(),
    secret: z.string().trim().min(8).max(500),
  })
  .strict()
  .refine((v) => v.secret.startsWith('shpat_') || (v.clientId ?? '') !== '', {
    error: 'paste the Client ID too',
    path: ['clientId'],
  });
export type ShopifyKeys = z.output<typeof shopifyKeys>;

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (typeof v === 'object' && v !== null ? (v as Row) : {});
const nodes = (v: unknown): Row[] => {
  const list = row(v).nodes;
  return Array.isArray(list) ? list.map(row) : [];
};
const money = (v: unknown) => row(row(v).shopMoney);

const PERSON =
  'firstName lastName defaultPhoneNumber { phoneNumber } defaultEmailAddress { emailAddress marketingState marketingUpdatedAt }';
const SHOP_MONEY = '{ shopMoney { amount currencyCode } }';

function person(v: unknown): ShopPerson | null {
  if (typeof v !== 'object' || v === null) return null;
  const c = row(v);
  const mail = row(c.defaultEmailAddress);
  const state = mail.marketingState;
  return {
    email: textOrNull(mail.emailAddress),
    firstName: textOrNull(c.firstName),
    lastName: textOrNull(c.lastName),
    phone: textOrNull(row(c.defaultPhoneNumber).phoneNumber),
    // Any other state (never asked, not confirmed yet) is neither a yes nor a no.
    marketing:
      state === 'SUBSCRIBED' || state === 'UNSUBSCRIBED'
        ? { agreed: state === 'SUBSCRIBED', at: textOrNull(mail.marketingUpdatedAt) }
        : null,
  };
}

const items = (v: unknown): ShopItem[] =>
  nodes(v).map((i) => ({ name: textOrNull(i.title) ?? 'Item', quantity: Number(i.quantity) || 1 }));

/** When the first money came in. */
const paidAt = (v: unknown): string | null =>
  (Array.isArray(v) ? v.map(row) : [])
    .filter((t) => (t.kind === 'SALE' || t.kind === 'CAPTURE') && t.status === 'SUCCESS')
    .flatMap((t) => textOrNull(t.processedAt) ?? [])
    .sort()[0] ?? null;

const HELD_BACK =
  'Shopify holds back your customers’ details. In the Dev Dashboard, open your app, ask for protected customer data (name, email and phone), and press “Check the shop now” here.';

export function openShopify(keys: ShopifyKeys, deps: ShopDeps = {}): OpenShop {
  const fetchImpl = deps.fetch ?? fetch;
  const wait =
    deps.wait ??
    ((ms: number) =>
      new Promise<void>((r) => {
        setTimeout(r, ms);
      }));
  let token = keys.secret.startsWith('shpat_') ? keys.secret : null;

  async function post(path: string, type: string, body: string, key?: string): Promise<Row> {
    let res: Response;
    try {
      res = await fetchImpl(`https://${keys.address}${path}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': type,
          Accept: 'application/json',
          ...(key === undefined ? {} : { 'X-Shopify-Access-Token': key }),
        },
        body,
        signal: AbortSignal.timeout(SHOP_TIMEOUT_MS),
      });
    } catch (cause) {
      throw new SamError('CONFLICT', 'Shopify could not be reached. Is the internet on?', {
        cause,
      });
    }
    if (res.status === 404) {
      throw new SamError('VALIDATION', `There is no Shopify shop at ${keys.address}`);
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new SamError(
        'VALIDATION',
        'Shopify does not accept these keys. Check them, and that your app is installed on this shop.',
      );
    }
    if (!res.ok) throw new SamError('CONFLICT', `Shopify answered ${String(res.status)}`);
    return row(await res.json().catch(() => null));
  }

  async function signIn(): Promise<string> {
    if (token !== null) return token;
    const answer = await post(
      '/admin/oauth/access_token',
      'application/x-www-form-urlencoded',
      new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: keys.clientId ?? '',
        client_secret: keys.secret,
      }).toString(),
    );
    if (typeof answer.access_token !== 'string') {
      throw new SamError('CONFLICT', 'Shopify gave no key for this app');
    }
    token = answer.access_token;
    return token;
  }

  async function ask(query: string, variables: Row = {}): Promise<Row> {
    for (let tries = 1; ; tries++) {
      const answer = await post(
        `/admin/api/${VERSION}/graphql.json`,
        'application/json',
        JSON.stringify({ query, variables }),
        await signIn(),
      );
      const errors = Array.isArray(answer.errors) ? answer.errors.map(row) : [];
      const [first] = errors;
      if (first === undefined) return row(answer.data);
      const code = row(first.extensions).code;
      if (code === 'THROTTLED' && tries < 6) {
        await wait(tries * 2_000);
        continue;
      }
      const says = typeof first.message === 'string' ? first.message : '';
      if (says.includes('not approved')) throw new SamError('CONFLICT', HELD_BACK);
      if (code === 'ACCESS_DENIED') {
        throw new SamError(
          'CONFLICT',
          `Your Shopify app may not read this yet. Give it these rights and install it again: ${SHOPIFY_SCOPES}`,
        );
      }
      throw new SamError('CONFLICT', `Shopify answered: ${says.slice(0, 200)}`);
    }
  }

  /** Every page of one list, oldest change first, so nothing slips between two pages. */
  async function* pages<T>(
    list: string,
    first: number,
    fields: string,
    filter: string | null,
    turn: (r: Row) => T | null,
  ): AsyncGenerator<T[]> {
    let after: string | null = null;
    do {
      const data: Row = await ask(
        `query($after: String, $filter: String) { ${list}(first: ${String(first)}, after: $after, query: $filter, sortKey: ${list === 'abandonedCheckouts' ? 'CREATED_AT' : 'UPDATED_AT'}) { nodes { ${fields} } pageInfo { hasNextPage endCursor } } }`,
        { after, filter },
      );
      yield nodes(data[list]).flatMap((n) => turn(n) ?? []);
      const page = row(row(data[list]).pageInfo);
      after = page.hasNextPage === true ? textOrNull(page.endCursor) : null;
    } while (after !== null);
  }
  const changed = (since: string | null) => (since === null ? null : `updated_at:>='${since}'`);

  return {
    about: async () => {
      const shop = row((await ask('{ shop { name currencyCode } }')).shop);
      return {
        name: textOrNull(shop.name) ?? keys.address,
        currency: textOrNull(shop.currencyCode) ?? '',
      };
    },
    people: (since) => pages('customers', 100, PERSON, changed(since), person),
    products: async function* (since) {
      const all = pages(
        'products',
        10,
        'title status variants(first: 50) { nodes { id title sku price } }',
        changed(since),
        (p) => {
          if (p.status !== 'ACTIVE') return null;
          const variants = nodes(p.variants);
          return variants.map((v) => ({
            externalId: String(v.id),
            name:
              variants.length === 1 && v.title === 'Default Title'
                ? String(p.title)
                : `${String(p.title)} (${String(v.title)})`,
            sku: textOrNull(v.sku),
            priceCents: shopCents(v.price),
          }));
        },
      );
      for await (const page of all) yield page.flat();
    },
    orders: (since) =>
      pages(
        'orders',
        20,
        `id name createdAt cancelledAt test totalPriceSet ${SHOP_MONEY} totalReceivedSet ${SHOP_MONEY}
         totalRefundedSet ${SHOP_MONEY} customer { ${PERSON} } lineItems(first: 10) { nodes { title quantity } }
         transactions(first: 10) { kind status processedAt }`,
        changed(since),
        (o) =>
          // Orders the shop made to try things out are no sales.
          o.test === true
            ? null
            : {
                externalId: String(o.id),
                number: String(o.name),
                person: person(o.customer),
                currency: String(money(o.totalPriceSet).currencyCode),
                totalCents: shopCents(money(o.totalPriceSet).amount),
                paidCents: shopCents(money(o.totalReceivedSet).amount),
                refundedCents: shopCents(money(o.totalRefundedSet).amount),
                cancelled: o.cancelledAt != null,
                items: items(o.lineItems),
                orderedAt: String(o.createdAt),
                paidAt: paidAt(o.transactions),
              },
      ),
    baskets: (since) =>
      pages(
        'abandonedCheckouts',
        20,
        `id createdAt completedAt abandonedCheckoutUrl totalPriceSet ${SHOP_MONEY}
         customer { ${PERSON} } lineItems(first: 10) { nodes { title quantity } }`,
        `created_at:>='${since}'`,
        (b) => {
          const who = person(b.customer);
          const url = textOrNull(b.abandonedCheckoutUrl);
          if (who?.email == null || url?.startsWith('https://') !== true) return null;
          return {
            externalId: String(b.id),
            person: who,
            currency: String(money(b.totalPriceSet).currencyCode),
            totalCents: shopCents(money(b.totalPriceSet).amount),
            items: items(b.lineItems),
            url,
            leftAt: String(b.createdAt),
            bought: b.completedAt != null,
          };
        },
      ),
  };
}

/** A pretend Shopify for tests; nothing here reaches the internet. */
export type Row = Record<string, unknown>;
export const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));
export const usd = (n: string) => ({ shopMoney: { amount: n, currencyCode: 'USD' } });

/** A pretend Shopify: what it holds can be changed between two looks. */
export function shopify(over: Partial<Record<string, Row[]>> = {}) {
  const held: Record<string, Row[]> = {
    customers: [],
    products: [],
    orders: [],
    abandonedCheckouts: [],
    ...over,
  };
  const asked: { url: string; body: string; headers: Record<string, string> }[] = [];
  let answer: ((query: string) => Promise<Response> | null) | null = null;
  const fetch = (async (url: string | URL, init: RequestInit) => {
    const body = init.body as string;
    asked.push({ url: String(url), body, headers: init.headers as Record<string, string> });
    if (String(url).endsWith('/access_token')) {
      return json({ access_token: 'day-key', scope: 'read_orders', expires_in: 86399 });
    }
    const { query, variables } = JSON.parse(body) as {
      query: string;
      variables: { after?: string };
    };
    const special = answer?.(query);
    if (special != null) return special;
    if (query.includes('shop { name')) {
      return json({ data: { shop: { name: 'Bloom', currencyCode: 'USD' } } });
    }
    const list = Object.keys(held).find((k) => query.includes(`${k}(first`)) ?? '';
    const all = held[list] ?? [];
    const from = Number(variables.after ?? 0);
    return json({
      data: {
        [list]: {
          nodes: all.slice(from, from + 1),
          pageInfo: { hasNextPage: from + 1 < all.length, endCursor: String(from + 1) },
        },
      },
    });
  }) as unknown as typeof globalThis.fetch;
  return {
    held,
    asked,
    deps: { fetch, wait: () => Promise.resolve() },
    say: (f: typeof answer) => {
      answer = f;
    },
  };
}

export const person = (email: string, state = 'NOT_SUBSCRIBED', first = 'Ann'): Row => ({
  firstName: first,
  lastName: 'Lee',
  defaultPhoneNumber: { phoneNumber: '+14155550123' },
  defaultEmailAddress: { emailAddress: email, marketingState: state, marketingUpdatedAt: null },
});
export const order = (id: string, over: Row = {}): Row => ({
  id: `gid://shopify/Order/${id}`,
  name: `#${id}`,
  createdAt: '2026-11-20T10:00:00Z',
  cancelledAt: null,
  test: false,
  totalPriceSet: usd('50.00'),
  totalReceivedSet: usd('50.00'),
  totalRefundedSet: usd('0.00'),
  customer: person('ann@shop.example'),
  lineItems: { nodes: [{ title: 'Red roses', quantity: 2 }] },
  transactions: [{ kind: 'SALE', status: 'SUCCESS', processedAt: '2026-11-20T10:01:00Z' }],
  ...over,
});

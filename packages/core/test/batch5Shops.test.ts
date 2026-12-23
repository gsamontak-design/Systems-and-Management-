import { describe, expect, it } from 'vitest';
import {
  addEtsyFile,
  basketCounts,
  connectShop,
  createContact,
  createProduct,
  customerValue,
  disconnectShop,
  eraseContact,
  exportContactData,
  findContactByEmail,
  getSubscription,
  hasShops,
  listProducts,
  listShopOrders,
  listShops,
  mergeContacts,
  overview,
  sendBasketEmails,
  setBasketEmail,
  subscribe,
  syncShop,
  syncShops,
  unsubscribe,
  protectSecrets,
  saveSettings,
  type Ctx,
  type OutgoingEmail,
} from '../src/index.js';
import { json, order, person, shopify, usd, type Row } from './fakeShopify.js';
import { makeCtx } from './helpers.js';

/** A stand-in Keychain. */
const keychain = () => {
  let key: string | null = null;
  return {
    read: () => key,
    add: (k: string) => {
      key = k;
    },
  };
};

const KEYS = { address: 'bloom', clientId: 'abc', secret: 'secret-secret' };
const events = (ctx: Ctx) =>
  ctx.db.prepare("SELECT type FROM events WHERE type LIKE 'shop.%' ORDER BY rowid").pluck().all();
const moneyIn = (ctx: Ctx) =>
  overview(ctx, { period: 'last_30_days' }).kpis.find((k) => k.key === 'revenue')?.value;

describe('Shopify', () => {
  it('brings in customers, products and orders, once', async () => {
    const ctx = makeCtx();
    const s = shopify({
      customers: [person('ann@shop.example', 'SUBSCRIBED'), person('bob@shop.example')],
      products: [
        {
          title: 'Roses',
          status: 'ACTIVE',
          variants: {
            nodes: [
              { id: 'v1', title: 'Red', sku: 'R1', price: '10.00' },
              { id: 'v2', title: 'White', sku: 'KNOWN', price: '12.50' },
            ],
          },
        },
        {
          title: 'Old',
          status: 'ARCHIVED',
          variants: { nodes: [{ id: 'v3', title: 'Default Title' }] },
        },
        {
          title: 'Vase',
          status: 'ACTIVE',
          variants: { nodes: [{ id: 'v4', title: 'Default Title', sku: '', price: '5' }] },
        },
      ],
      orders: [order('1001'), order('1002', { test: true })],
    });
    createProduct(ctx, { name: 'My white roses', sku: 'KNOWN', unitPrice: 99, currency: 'USD' });
    protectSecrets(ctx.db, keychain());
    const shop = await connectShop(ctx, 'shopify', KEYS, s.deps);
    expect(shop).toMatchObject({ name: 'Bloom', connected: true, complete: false, orders: 0 });
    expect(hasShops(ctx)).toBe(true);
    // The secret is in no readable place.
    const kept = ctx.db.prepare('SELECT value FROM workspace_meta').pluck().all().join();
    expect(kept).not.toContain('secret-secret');
    expect(s.asked[0]?.body).toContain('grant_type=client_credentials');

    for (let i = 0; i < 2; i++) {
      expect(await syncShop(ctx, shop.id, s.deps)).toMatchObject({ complete: true, orders: 1 });
      expect(listShopOrders(ctx)).toMatchObject([
        {
          number: '#1001',
          paidCents: 5000,
          contactName: 'Ann Lee',
          items: [{ name: 'Red roses', quantity: 2 }],
        },
      ]);
      expect(moneyIn(ctx)).toBe(5000);
    }
    expect(s.asked.at(-1)?.headers['X-Shopify-Access-Token']).toBe('day-key');
    expect(
      listProducts(ctx)
        .map((p) => [p.name, p.unitPriceCents])
        .sort(),
    ).toEqual([
      ['My white roses', 9900],
      ['Roses (Red)', 1000],
      ['Vase', 500],
    ]);
    // Only the one who said yes in the shop may be emailed; buying is no yes.
    const ann = findContactByEmail(ctx, 'ann@shop.example');
    const bob = findContactByEmail(ctx, 'bob@shop.example');
    expect(ann).toMatchObject({ lifecycleStage: 'customer', phone: '+14155550123' });
    expect(getSubscription(ctx, ann?.id ?? '', 'email')).toMatchObject({
      status: 'subscribed',
      source: 'Shopify shop Bloom',
    });
    expect(getSubscription(ctx, bob?.id ?? '', 'email')).toBeNull();
    // The shop's past starts no automations.
    expect(events(ctx)).toEqual([]);
    expect(customerValue(ctx, 'contact', ann?.id ?? '')).toMatchObject([
      { paidCents: 5000, orders: 1, invoices: 0, firstPaidAt: '2026-11-20T10:01:00.000Z' },
    ]);
  });

  it('follows refunds and new prices, and tells automations what is new', async () => {
    const ctx = makeCtx();
    const s = shopify({
      products: [
        {
          title: 'Vase',
          status: 'ACTIVE',
          variants: { nodes: [{ id: 'v', title: 'Default Title', price: '5' }] },
        },
      ],
    });
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    ctx.advance(60_000);
    const now = ctx.now().toISOString();
    s.held.orders = [order('7', { createdAt: now, transactions: null })];
    await syncShop(ctx, id, s.deps);
    s.held.orders = [order('7', { createdAt: now, totalRefundedSet: usd('20.00') })];
    s.held.products = [
      {
        title: 'Tall vase',
        status: 'ACTIVE',
        variants: { nodes: [{ id: 'v', title: 'Default Title', price: '6' }] },
      },
    ];
    await syncShop(ctx, id, s.deps);
    await syncShop(ctx, id, s.deps);
    expect(events(ctx)).toEqual(['shop.order_placed', 'shop.order_refunded']);
    expect(listShopOrders(ctx)[0]).toMatchObject({ refundedCents: 2000 });
    expect(listProducts(ctx)).toMatchObject([{ name: 'Tall vase', unitPriceCents: 600 }]);
    // Later looks only ask for what changed.
    expect(s.asked.at(-1)?.body).toContain("updated_at:>='2026-");
  });

  it('never subscribes over a no, and passes on a no', async () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@shop.example' });
    unsubscribe(ctx, ann.id, 'email', 'they asked');
    const bob = createContact(ctx, { email: 'bob@shop.example' });
    subscribe(ctx, bob.id, { channel: 'email', basis: 'consent', source: 'form' });
    const s = shopify({
      customers: [person('ann@shop.example', 'SUBSCRIBED')],
    });
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    await syncShop(ctx, id, s.deps);
    expect(getSubscription(ctx, ann.id, 'email')?.status).toBe('unsubscribed');
    // They left the shop's list before they said yes to the business itself: that yes counts.
    const no = (at: string) => ({
      ...person('bob@shop.example'),
      defaultEmailAddress: {
        emailAddress: 'bob@shop.example',
        marketingState: 'UNSUBSCRIBED',
        marketingUpdatedAt: at,
      },
    });
    s.held.customers = [no('2020-01-01T00:00:00Z')];
    await syncShop(ctx, id, s.deps);
    expect(getSubscription(ctx, bob.id, 'email')?.status).toBe('subscribed');
    s.held.customers = [no('2099-01-01T00:00:00Z')];
    await syncShop(ctx, id, s.deps);
    expect(getSubscription(ctx, bob.id, 'email')?.status).toBe('unsubscribed');
  });

  it('never brings back someone who was erased', async () => {
    const ctx = makeCtx();
    const s = shopify({ orders: [order('1')] });
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    await syncShop(ctx, id, s.deps);
    const ann = findContactByEmail(ctx, 'ann@shop.example')?.id ?? '';
    expect(exportContactData(ctx, ann)).toMatchObject({ shopOrders: [{ number: '#1' }] });
    eraseContact(ctx, ann, 'ann@shop.example');
    await syncShop(ctx, id, s.deps);
    expect(findContactByEmail(ctx, 'ann@shop.example')).toBeNull();
    expect(listShopOrders(ctx)).toMatchObject([
      { contactId: null, contactName: null, paidCents: 5000 },
    ]);
  });

  it('keeps the orders with the person two records are merged into', async () => {
    const ctx = makeCtx();
    const s = shopify({ orders: [order('1')] });
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    await syncShop(ctx, id, s.deps);
    const keep = createContact(ctx, { email: 'ann@work.example' });
    mergeContacts(ctx, keep.id, findContactByEmail(ctx, 'ann@shop.example')?.id ?? '');
    expect(listShopOrders(ctx, { contactId: keep.id })).toHaveLength(1);
  });

  it('says plainly what is wrong', async () => {
    const ctx = makeCtx();
    const s = shopify();
    await expect(
      connectShop(ctx, 'shopify', { address: 'x.example', secret: 'shpat_12345' }, s.deps),
    ).rejects.toThrow(/your shop’s address/);
    await expect(
      connectShop(ctx, 'shopify', { address: 'bloom', secret: 'secret-secret' }, s.deps),
    ).rejects.toThrow(/Client ID/);
    await expect(connectShop(ctx, 'etsy', KEYS, s.deps)).rejects.toThrow();
    const status = (n: number) => ({ fetch: (() => json({}, n)) as never });
    await expect(connectShop(ctx, 'shopify', KEYS, status(404))).rejects.toThrow(/no Shopify shop/);
    await expect(connectShop(ctx, 'shopify', KEYS, status(400))).rejects.toThrow(
      /does not accept these keys/,
    );
    await expect(connectShop(ctx, 'shopify', KEYS, status(500))).rejects.toThrow(/answered 500/);
    await expect(connectShop(ctx, 'shopify', KEYS, status(200))).rejects.toThrow(/gave no key/);
    await expect(
      connectShop(ctx, 'shopify', KEYS, {
        fetch: () => Promise.reject(new Error('off')),
      }),
    ).rejects.toThrow(/could not be reached/);
    expect(listShops(ctx)).toEqual([]);

    const { id } = await connectShop(
      ctx,
      'shopify',
      { address: 'bloom', secret: 'shpat_12345' },
      s.deps,
    );
    const error = (message: string, code?: string) => () =>
      json({ data: null, errors: [{ message, extensions: { code } }] });
    s.say(error('This app is not approved to use the email field'));
    await expect(syncShop(ctx, id, s.deps)).rejects.toThrow(/protected customer data/);
    s.say(error('no', 'ACCESS_DENIED'));
    expect(await syncShops(ctx, s.deps)).toMatchObject({ fresh: [], problems: [/read_orders/] });
    expect(listShops(ctx)[0]?.problem).toMatch(/read_orders/);
    s.say(error('Broken'));
    await expect(syncShop(ctx, id, s.deps)).rejects.toThrow(/Broken/);
    s.say(error('slow', 'THROTTLED'));
    await expect(syncShop(ctx, id, s.deps)).rejects.toThrow(/slow/);
    let busy = 2;
    s.say(() => (busy-- > 0 ? error('slow', 'THROTTLED')() : null));
    expect(await syncShops(ctx, s.deps)).toEqual({ fresh: [id], problems: [] });
    expect(listShops(ctx)[0]?.problem).toBeNull();
  });

  it('is not looked at twice at once, and keeps what came in when disconnected', async () => {
    const ctx = makeCtx();
    const s = shopify({ orders: [order('1')] });
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    const first = syncShop(ctx, id, s.deps);
    await expect(syncShop(ctx, id, s.deps)).rejects.toThrow(/already looking/);
    await first;
    expect(disconnectShop(ctx, id)).toMatchObject({ connected: false, orders: 1 });
    expect(hasShops(ctx)).toBe(false);
    await expect(syncShop(ctx, id, s.deps)).rejects.toThrow(/again first/);
    expect((await connectShop(ctx, 'shopify', KEYS, s.deps)).id).toBe(id);
    expect(() => disconnectShop(ctx, 'nope')).toThrow();
  });
});

describe('the email about a basket left behind', () => {
  const basket = (id: string, email: string, over: Row = {}): Row => ({
    id,
    createdAt: '2026-12-03T10:00:00Z',
    completedAt: null,
    abandonedCheckoutUrl: `https://bloom.myshopify.com/checkouts/${id}?key=a(b)`,
    totalPriceSet: usd('30.00'),
    customer: person(email, 'SUBSCRIBED'),
    lineItems: { nodes: [{ title: 'Tulips [x](https://evil.example)', quantity: 3 }] },
    ...over,
  });
  async function setUp(over: Partial<Record<string, Row[]>> = {}) {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      defaultCurrency: 'USD',
      postalAddress: '1 Main St, Town',
    });
    const s = shopify(over);
    const { id } = await connectShop(ctx, 'shopify', KEYS, s.deps);
    ctx.db.prepare("UPDATE shops SET created_at = '2026-12-01T00:00:00.000Z'").run();
    const mail: OutgoingEmail[] = [];
    const transport = {
      send: (m: OutgoingEmail) => {
        mail.push(m);
        return Promise.resolve({ providerMessageId: String(mail.length) });
      },
    };
    const go = async () => {
      const { fresh } = await syncShops(ctx, s.deps);
      return sendBasketEmails(ctx, transport, fresh);
    };
    return { ctx, s, id, mail, go };
  }
  const left = (ctx: { now: () => Date }, hoursAgo: number) =>
    new Date(ctx.now().getTime() - hoursAgo * 3_600_000).toISOString();

  it('goes once, to people who said yes, and not to those who bought', async () => {
    const { ctx, s, id, mail, go } = await setUp();
    s.held.abandonedCheckouts = [
      basket('1', 'ann@shop.example', { createdAt: left(ctx, 5) }),
      basket('2', 'bob@shop.example', {
        createdAt: left(ctx, 5),
        customer: person('bob@shop.example'),
      }),
      basket('3', 'cat@shop.example', { createdAt: left(ctx, 5) }),
      basket('4', 'dan@shop.example', { createdAt: left(ctx, 1) }),
      basket('5', 'eve@shop.example', { createdAt: left(ctx, 5), completedAt: left(ctx, 4) }),
      basket('6', 'nobody@shop.example', { customer: null }),
      basket('7', 'ann@shop.example', { createdAt: left(ctx, 6) }),
    ];
    s.held.orders = [order('1', { createdAt: left(ctx, 2), customer: person('cat@shop.example') })];
    // Off until the owner switches it on.
    expect(await go()).toEqual({ sent: 0 });
    expect(basketCounts(ctx, id)).toEqual({ open: 3, mayNot: 1, emailed: 0 });
    const { templateId } = setBasketEmail(ctx, id, { on: true, hours: 4 });
    expect(await go()).toEqual({ sent: 1 });
    expect(mail.map((m) => m.to)).toEqual([expect.stringContaining('ann@shop.example')]);
    expect(mail[0]?.text).toContain('Tulips');
    expect(mail[0]?.html).toContain('Back to your basket');
    // What a product is called can't become a link of its own.
    expect(mail[0]?.html).not.toContain('evil.example"');
    expect(await go()).toEqual({ sent: 0 });
    expect(events(ctx)).toContain('shop.basket_left');
    expect(basketCounts(ctx, id).emailed).toBe(1);
    // Dan's turn comes once enough time went by, unless he bought.
    ctx.advance(4 * 3_600_000);
    s.held.orders.push(
      order('2', { createdAt: ctx.now().toISOString(), customer: person('dan@shop.example') }),
    );
    expect(await go()).toEqual({ sent: 0 });
    // Off and on again keeps the same email.
    expect(setBasketEmail(ctx, id, { on: false, hours: 4 })).toEqual({ templateId: null });
    expect(setBasketEmail(ctx, id, { on: true, hours: 4 })).toEqual({ templateId });
  });

  it('leaves old baskets alone and is only for shops that tell about them', async () => {
    const { ctx, s, id, mail, go } = await setUp();
    s.held.abandonedCheckouts = [basket('1', 'ann@shop.example', { createdAt: left(ctx, 100) })];
    setBasketEmail(ctx, id, { on: true, hours: 1 });
    expect(await go()).toEqual({ sent: 0 });
    expect(mail).toEqual([]);
    addEtsyFile(ctx, ETSY);
    const etsy = listShops(ctx).find((x) => x.kind === 'etsy')?.id ?? '';
    expect(() => setBasketEmail(ctx, etsy, { on: true, hours: 1 })).toThrow(/does not tell/);
  });
});

const ETSY = `Sale Date,Order ID,Buyer User ID,Full Name,Number of Items,Currency,Order Value,Order Total,Status,Adjusted Order Total
11/28/26,3001,ann1,Ann Lee,2,USD,18.00,"1,020.50",,
11/29/26,3002,bob1,Bob Ray,1,USD,18.00,20.00,,5.00
`;

describe('Etsy’s own file', () => {
  it('counts each order once, however often the file is added', () => {
    const ctx = makeCtx();
    expect(addEtsyFile(ctx, ETSY)).toEqual({ added: 2, changed: 0 });
    expect(addEtsyFile(ctx, ETSY)).toEqual({ added: 0, changed: 0 });
    expect(addEtsyFile(ctx, ETSY.replace(',,5.00', ',,0.00'))).toEqual({ added: 0, changed: 1 });
    expect(listShopOrders(ctx)).toMatchObject([
      { number: '#3002', paidCents: 2000, refundedCents: 2000, contactId: null },
      { number: '#3001', paidCents: 102050, refundedCents: 0 },
    ]);
    expect(moneyIn(ctx)).toBe(102050);
    expect(hasShops(ctx)).toBe(false);
  });

  it('refuses other files', () => {
    const ctx = makeCtx();
    expect(() => addEtsyFile(ctx, 'a,b\n1,2')).toThrow(/orders file/);
    expect(() => addEtsyFile(ctx, ETSY.replace('11/28/26', 'soon'))).toThrow(/Line 2.*date/);
    expect(() => addEtsyFile(ctx, ETSY.replace(',3001,', ',,'))).toThrow(/order number/);
    expect(listShops(ctx)).toEqual([]);
  });
});

describe('WooCommerce', () => {
  const woo = {
    address: 'https://bloom.example/shop/',
    key: `ck_${'a'.repeat(40)}`,
    secret: `cs_${'b'.repeat(40)}`,
  };
  const held: Record<string, unknown> = {
    'data/currencies/current': { code: 'EUR' },
    customers: [
      {
        id: 1,
        email: 'ann@shop.example',
        first_name: 'Ann',
        last_name: '',
        date_created_gmt: '2026-11-01T00:00:00',
        billing: { phone: 'call me' },
      },
    ],
    products: [{ id: 5, name: 'Vase', sku: 'V1', price: '9.99' }],
    orders: [
      {
        id: 9,
        number: '9',
        status: 'processing',
        currency: 'EUR',
        total: '19.98',
        date_created_gmt: '2026-11-20T10:00:00',
        date_paid_gmt: '2026-11-21T10:00:00',
        billing: { email: 'ann@shop.example', first_name: 'Ann' },
        line_items: [{ name: 'Vase', quantity: 2 }],
        refunds: [{ id: 1, total: '-9.99' }],
      },
      {
        id: 10,
        number: '10',
        status: 'pending',
        currency: 'EUR',
        total: '5.00',
        date_created_gmt: '2026-11-20T10:00:00',
        date_paid_gmt: null,
        billing: { email: '' },
        line_items: [],
        refunds: [],
      },
      {
        id: 11,
        number: '11',
        status: 'checkout-draft',
        currency: 'EUR',
        total: '5.00',
        date_created_gmt: '2026-11-20T10:00:00',
      },
    ],
  };
  const lookup = () => Promise.resolve(['93.184.216.34']);
  it('brings in orders with the owner’s own keys, and subscribes nobody', async () => {
    const ctx = makeCtx();
    const asked: { url: URL; auth: string }[] = [];
    const deps = {
      lookup,
      fetch: ((url: URL | string, init: RequestInit) => {
        const u = new URL(String(url));
        asked.push({ url: u, auth: (init.headers as Record<string, string>).Authorization ?? '' });
        return json(held[u.pathname.replace('/wp-json/wc/v3/', '')] ?? []);
      }) as never,
    };
    const { id } = await connectShop(ctx, 'woocommerce', woo, deps);
    for (let i = 0; i < 2; i++) await syncShop(ctx, id, deps);
    expect(asked.every((a) => a.url.protocol === 'https:' && a.url.host === 'bloom.example')).toBe(
      true,
    );
    expect(asked[0]?.auth).toMatch(/^Basic /);
    expect(asked.at(-1)?.url.searchParams.get('modified_after')).toMatch(/^2026-/);
    expect(listShops(ctx)).toMatchObject([
      { name: 'bloom.example', orders: 2, tellsBaskets: false },
    ]);
    expect(
      listShopOrders(ctx)
        .map((o) => [o.number, o.paidCents, o.refundedCents])
        .sort(),
    ).toEqual([
      ['#10', 0, 0],
      ['#9', 1998, 999],
    ]);
    const ann = findContactByEmail(ctx, 'ann@shop.example');
    expect(ann).toMatchObject({ phone: null, source: 'WooCommerce' });
    expect(getSubscription(ctx, ann?.id ?? '', 'email')).toBeNull();
    expect(() => setBasketEmail(ctx, id, { on: true, hours: 4 })).toThrow(/does not tell/);
  });

  it('refuses an address that is not safe, and says what is wrong', async () => {
    const ctx = makeCtx();
    const go = (address: string, fetch: unknown, key = woo.key) =>
      connectShop(ctx, 'woocommerce', { ...woo, address, key }, { fetch: fetch as never, lookup });
    const status = (n: number) => () => json({}, n);
    await expect(go('http://bloom.example', status(200))).rejects.toThrow(/https/);
    await expect(go('not a site', status(200))).rejects.toThrow(/https/);
    await expect(go('bloom.example', status(200), 'nope')).rejects.toThrow(/ck_/);
    await expect(go('bloom.example', status(401))).rejects.toThrow(/does not accept these keys/);
    await expect(go('bloom.example', status(404))).rejects.toThrow(/No WooCommerce/);
    await expect(go('bloom.example', status(500))).rejects.toThrow(/answered 500/);
    await expect(
      go('bloom.example', () => Promise.resolve(new Response(null, { status: 301 }))),
    ).rejects.toThrow(/another address/);
    await expect(go('bloom.example', () => Promise.resolve(new Response('<p>')))).rejects.toThrow(
      /can’t read/,
    );
    await expect(go('bloom.example', () => Promise.reject(new Error('off')))).rejects.toThrow(
      /could not be reached/,
    );
    await expect(
      connectShop(ctx, 'woocommerce', woo, {
        fetch: status(200),
        lookup: () => Promise.resolve(['10.0.0.1']),
      }),
    ).rejects.toThrow();
    expect(listShops(ctx)).toEqual([]);
  });
});

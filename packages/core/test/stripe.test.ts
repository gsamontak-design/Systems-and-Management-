import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import {
  createInvoice,
  getInvoice,
  issueInvoice,
  recordPayment,
  voidInvoice,
} from '../src/revenue/invoices.js';
import {
  createPaymentLink,
  explainStripeError,
  fromStripeAmount,
  saveStripeAccount,
  stripeStatus,
  syncStripePayments,
  toStripeAmount,
} from '../src/revenue/stripe.js';
import { makeCtx } from './helpers.js';

interface Link {
  id: string;
  url: string;
  active: boolean;
  metadata: Record<string, string>;
  params: Record<string, string>;
}
interface Session {
  id: string;
  payment_status: string;
  amount_total: number | null;
  currency: string | null;
  created: number;
}

/** A tiny pretend Stripe, answering the calls SAM makes. */
function fakeStripe() {
  const links = new Map<string, Link>();
  const sessions = new Map<string, Session[]>();
  const calls: string[] = [];
  let failNext: { status: number; body: unknown } | null = null;
  const fetchImpl = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    const headers = init.headers as Record<string, string>;
    calls.push(`${init.method ?? 'GET'} ${url.pathname}`);
    expect(headers.Authorization).toBe('Bearer sk_test_abcdefghijklmnop');
    expect(headers['Stripe-Version']).toBe('2025-07-30.basil');
    const reply = (status: number, body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (failNext !== null) {
      const f = failNext;
      failNext = null;
      return reply(f.status, f.body);
    }
    const params = Object.fromEntries(new URLSearchParams(init.body as string | undefined));
    const one = /^\/v1\/payment_links\/(\w+)$/.exec(url.pathname)?.[1];
    if (init.method === 'POST' && url.pathname === '/v1/payment_links') {
      const id = `plink_${String(links.size + 1)}`;
      const link: Link = {
        id,
        url: `https://buy.stripe.com/${id}`,
        active: true,
        metadata: {
          sam_invoice: params['metadata[sam_invoice]'] ?? '',
          sam_amount: params['metadata[sam_amount]'] ?? '',
        },
        params,
      };
      links.set(id, link);
      return reply(200, link);
    }
    const link = one === undefined ? undefined : links.get(one);
    if (link !== undefined) {
      if (init.method === 'POST') link.active = params.active !== 'false';
      return reply(200, link);
    }
    if (url.pathname === '/v1/checkout/sessions') {
      expect(url.searchParams.get('status')).toBe('complete');
      return reply(200, { data: sessions.get(url.searchParams.get('payment_link') ?? '') ?? [] });
    }
    return reply(404, { error: { message: 'No such thing' } });
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    links,
    calls,
    pay: (linkId: string, s: Partial<Session> & { id: string }) => {
      sessions.set(linkId, [
        ...(sessions.get(linkId) ?? []),
        { payment_status: 'paid', amount_total: 0, currency: 'gbp', created: 1_796_000_000, ...s },
      ]);
    },
    fail: (status: number, body: unknown = {}) => {
      failNext = { status, body };
    },
  };
}

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const ann = createContact(ctx, { email: 'ann@mail.example' });
  const inv = createInvoice(ctx, {
    contactId: ann.id,
    lines: [{ name: 'Flowers', unitPrice: 120, quantity: 1 }],
  });
  return { ctx, ann, inv };
}

describe('Stripe payments', () => {
  it('keeps the key private and checks its shape', () => {
    const { ctx } = setup();
    expect(stripeStatus(ctx)).toEqual({ connected: false });
    expect(() => saveStripeAccount(ctx, { secretKey: 'pk_test_123' })).toThrow('sk_ or rk_');
    expect(saveStripeAccount(ctx, { secretKey: 'rk_live_abcdefghijklmnop' })).toEqual({
      live: true,
    });
    expect(stripeStatus(ctx)).toEqual({ connected: true, live: true });
    expect(saveStripeAccount(ctx, { secretKey: ' sk_test_abcdefghijklmnop ' })).toEqual({
      live: false,
    });
  });

  it('converts amounts for currencies without cents or with thousandths', () => {
    expect(toStripeAmount(12345, 'GBP')).toBe(12345);
    expect(toStripeAmount(500000, 'JPY')).toBe(5000);
    expect(toStripeAmount(1250, 'KWD')).toBe(12500);
    expect(fromStripeAmount(5000, 'JPY')).toBe(500000);
    expect(fromStripeAmount(12500, 'KWD')).toBe(1250);
    expect(fromStripeAmount(999, 'USD')).toBe(999);
  });

  it('explains Stripe’s errors in plain words', () => {
    expect(explainStripeError(401, undefined)).toContain('did not accept the key');
    expect(explainStripeError(403, undefined)).toContain('Payment Links (write)');
    expect(explainStripeError(429, undefined)).toContain('slow down');
    expect(explainStripeError(400, 'Bad currency')).toBe('Stripe said: Bad currency');
    expect(explainStripeError(500, undefined)).toBe('Stripe said: error 500');
  });

  it('makes a pay link for what is owed, and records the card payment', async () => {
    const { ctx, ann, inv } = setup();
    const stripe = fakeStripe();
    await expect(createPaymentLink(ctx, inv.id, stripe.fetchImpl)).rejects.toThrow(
      'Connect Stripe first',
    );
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const linked = await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    expect(linked).toMatchObject({
      status: 'open',
      paymentLinkUrl: 'https://buy.stripe.com/plink_1',
    });
    expect(stripe.links.get('plink_1')?.params).toMatchObject({
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'gbp',
      'line_items[0][price_data][unit_amount]': '12000',
      'line_items[0][price_data][product_data][name]': 'Bloom invoice INV-1001',
      'restrictions[completed_sessions][limit]': '1',
      'metadata[sam_invoice]': inv.id,
    });
    // Asking again with nothing changed reuses the link.
    expect((await createPaymentLink(ctx, inv.id, stripe.fetchImpl)).paymentLinkUrl).toBe(
      'https://buy.stripe.com/plink_1',
    );
    expect(stripe.links.size).toBe(1);

    // After a part payment by bank, a new link for the rest replaces the old one.
    recordPayment(ctx, inv.id, { amount: 20, method: 'bank_transfer' });
    const relinked = await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    expect(relinked.paymentLinkUrl).toBe('https://buy.stripe.com/plink_2');
    expect(stripe.links.get('plink_2')?.params['line_items[0][price_data][unit_amount]']).toBe(
      '10000',
    );
    expect(stripe.links.get('plink_1')?.active).toBe(false);

    expect(await syncStripePayments(ctx, stripe.fetchImpl)).toEqual({ payments: 0, failed: [] });
    stripe.pay('plink_2', { id: 'cs_open', payment_status: 'unpaid', amount_total: 10000 });
    stripe.pay('plink_2', { id: 'cs_zero', amount_total: null });
    stripe.pay('plink_2', { id: 'cs_paid', amount_total: 10000, currency: null });
    expect(await syncStripePayments(ctx, stripe.fetchImpl)).toEqual({ payments: 1, failed: [] });
    const paid = getInvoice(ctx, inv.id);
    expect(paid).toMatchObject({ status: 'paid', balanceCents: 0 });
    expect(paid.paidAt).toBe(new Date(1_796_000_000_000).toISOString());
    expect(stripe.links.get('plink_2')?.active).toBe(false);
    expect(contactTimeline(ctx, ann.id).items.map((e) => e.type)).toContain('invoice.paid');
    // Paid invoices aren't checked again.
    const before = stripe.calls.length;
    expect(await syncStripePayments(ctx, stripe.fetchImpl)).toEqual({ payments: 0, failed: [] });
    expect(stripe.calls.length).toBe(before);
    await expect(createPaymentLink(ctx, inv.id, stripe.fetchImpl)).rejects.toThrow('paid');
  });

  it('counts payments made on an old link before replacing it', async () => {
    const { ctx, inv } = setup();
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const stripe = fakeStripe();
    await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    stripe.pay('plink_1', { id: 'cs_1', amount_total: 12000 });
    // The link was switched off on Stripe's side, so a new one is made; the payment still counts.
    const first = stripe.links.get('plink_1');
    if (first !== undefined) first.active = false;
    await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    expect(getInvoice(ctx, inv.id).status).toBe('paid');
  });

  it('reports Stripe problems per invoice and keeps going', async () => {
    const { ctx, inv } = setup();
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const stripe = fakeStripe();
    stripe.fail(401, { error: { message: 'Invalid API Key' } });
    await expect(createPaymentLink(ctx, inv.id, stripe.fetchImpl)).rejects.toThrow(
      'did not accept the key',
    );
    stripe.fail(200, { nothing: true });
    await expect(createPaymentLink(ctx, inv.id, stripe.fetchImpl)).rejects.toThrow(
      'did not return a payment link',
    );
    await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    stripe.fail(500, 'not json at all');
    expect(await syncStripePayments(ctx, stripe.fetchImpl)).toEqual({
      payments: 0,
      failed: [{ invoice: 'INV-1001', reason: 'Stripe said: error 500' }],
    });
    const offline = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    expect((await syncStripePayments(ctx, offline)).failed[0]?.reason).toContain(
      'Could not reach Stripe',
    );
    // An unreachable Stripe while switching off a paid link doesn't undo the payment.
    stripe.pay('plink_1', { id: 'cs_9', amount_total: 12000 });
    let n = 0;
    const flaky = ((input: string, init: RequestInit) => {
      n++;
      return n === 1 ? stripe.fetchImpl(input, init) : Promise.reject(new Error('offline'));
    }) as unknown as typeof fetch;
    expect(await syncStripePayments(ctx, flaky)).toEqual({ payments: 1, failed: [] });
    // Strings thrown by fetch are reported too.
    const other = createInvoice(ctx, { lines: [{ name: 'x', unitPrice: 5, quantity: 1 }] });
    await createPaymentLink(ctx, other.id, stripe.fetchImpl);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const weird = (() => Promise.reject('weird')) as unknown as typeof fetch;
    expect((await syncStripePayments(ctx, weird)).failed[0]?.reason).toContain('Could not reach');
    issueInvoice(ctx, other.id);
    voidInvoice(ctx, other.id);
    await expect(createPaymentLink(ctx, other.id, stripe.fetchImpl)).rejects.toThrow('void');
  });

  it('skips a payment Stripe reports twice', async () => {
    const { ctx, inv } = setup();
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const stripe = fakeStripe();
    await createPaymentLink(ctx, inv.id, stripe.fetchImpl);
    stripe.pay('plink_1', { id: 'cs_a', amount_total: 5000 });
    stripe.pay('plink_1', { id: 'cs_a', amount_total: 5000 });
    expect((await syncStripePayments(ctx, stripe.fetchImpl)).payments).toBe(1);
    expect(getInvoice(ctx, inv.id).paidCents).toBe(5000);
  });
});

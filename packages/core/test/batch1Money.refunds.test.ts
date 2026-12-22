import { describe, expect, it } from 'vitest';
import {
  aiTools,
  builtInActions,
  createContact,
  createInvoice,
  createUser,
  customerStatement,
  finishRefund,
  getInvoice,
  issueInvoice,
  listCreditNotes,
  listPayments,
  listRefunds,
  recordPayment,
  refundPayment,
  runReport,
  saveStripeAccount,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx } from './helpers.js';

type Reply = { status: number; body: unknown } | 'lost';

/** A pretend Stripe that only knows checkouts and refunds. Nothing here goes to the real one. */
function setup(currency = 'GBP') {
  const ctx = makeCtx();
  const owner = ensureOwnerCtx(ctx);
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  const ann = createContact(ctx, { email: 'ann@x.example' });
  const inv = issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId: ann.id,
      currency,
      lines: [{ name: 'A', quantity: 1, unitPrice: 100 }],
    }).id,
  );
  recordPayment(ctx, inv.id, { amount: 100, method: 'stripe', reference: 'cs_1' });
  const paymentId = listPayments(ctx, inv.id)[0]?.id ?? '';
  const sent = new Map<string, Record<string, unknown>>();
  const keys: string[] = [];
  const next: Reply[] = [];
  let intent: string | null = 'pi_1';
  const fetchImpl = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    const reply = (status: number, body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (url.pathname === '/v1/checkout/sessions/cs_1')
      return reply(200, { payment_intent: intent });
    expect(url.pathname).toBe('/v1/refunds');
    if (init.method === 'GET') return reply(200, { data: [...sent.values()] });
    const params = Object.fromEntries(new URLSearchParams(init.body as string));
    const key = (init.headers as Record<string, string>)['Idempotency-Key'] ?? '';
    keys.push(key);
    const planned = next.shift();
    if (planned !== undefined && planned !== 'lost') return reply(planned.status, planned.body);
    const refund = sent.get(key) ?? {
      id: `re_${String(sent.size + 1)}`,
      status: 'succeeded',
      amount: Number(params.amount),
      metadata: { sam_refund: params['metadata[sam_refund]'] },
    };
    sent.set(key, refund);
    // 'lost': Stripe did it, but the answer never came back.
    return planned === 'lost' ? Promise.reject(new Error('socket hang up')) : reply(200, refund);
  }) as unknown as typeof fetch;
  const refund = (amount: number, reason?: string) =>
    refundPayment(
      ctx,
      owner,
      { paymentId, amount, confirm: true, ...(reason === undefined ? {} : { reason }) },
      fetchImpl,
    );
  return {
    ctx,
    owner,
    ann,
    inv,
    paymentId,
    sent,
    keys,
    next,
    fetchImpl,
    refund,
    noIntent: () => (intent = null),
  };
}

describe('refunding a card payment', () => {
  it('sends part, then the rest, and the invoice asks for nothing again', async () => {
    const s = setup();
    expect(await s.refund(30, 'One was broken')).toMatchObject({
      status: 'done',
      amountCents: 3000,
      byName: 'Sam',
    });
    expect(getInvoice(s.ctx, s.inv.id)).toMatchObject({ status: 'paid', balanceCents: 0 });
    expect(listCreditNotes(s.ctx, { invoiceId: s.inv.id })[0]).toMatchObject({
      totalCents: 3000,
      reason: 'One was broken',
    });
    await expect(s.refund(80)).rejects.toThrow('Only £70.00 of this payment is left');
    await s.refund(70);
    expect(new Set(s.keys).size).toBe(2);
    expect([...s.sent.values()].map((r) => r.amount)).toEqual([3000, 7000]);
    expect(getInvoice(s.ctx, s.inv.id).balanceCents).toBe(0);
    const statement = customerStatement(s.ctx, { contactId: s.ann.id }).sections[0];
    expect(statement?.closingCents).toBe(0);
    expect(statement?.rows.filter((r) => r.what.startsWith('Refund'))).toHaveLength(2);
    const paid = runReport(s.ctx, { object: 'payments', measure: 'sum', field: 'amount' });
    expect(paid.total).toBe(0);
  });

  it('never sends twice when the answer is lost', async () => {
    const s = setup();
    s.next.push('lost');
    const r = await s.refund(40);
    expect(r).toMatchObject({ status: 'sending' });
    expect(r.problem).not.toBeNull();
    await expect(s.refund(10)).rejects.toThrow('not finished yet');
    expect(await finishRefund(s.ctx, s.owner, r.id, s.fetchImpl)).toMatchObject({ status: 'done' });
    expect(s.sent.size).toBe(1);
    expect(s.keys).toHaveLength(1);
    // Asking again changes nothing.
    await finishRefund(s.ctx, s.owner, r.id, s.fetchImpl);
    expect(listCreditNotes(s.ctx, { invoiceId: s.inv.id })).toHaveLength(1);
  });

  it('sends it again with the same key when Stripe never got it', async () => {
    const s = setup();
    s.next.push({ status: 500, body: { error: { message: 'Oops' } } });
    const r = await s.refund(40);
    expect(r.status).toBe('sending');
    expect((await finishRefund(s.ctx, s.owner, r.id, s.fetchImpl)).status).toBe('done');
    expect(s.keys[0]).toBe(s.keys[1]);
    expect(s.keys[0]).toBe(`sam-refund-${r.id}`);
  });

  it('says so when Stripe refuses or cannot do it, and changes no invoice', async () => {
    const s = setup();
    s.next.push({ status: 400, body: { error: { message: 'Charge already refunded' } } });
    await expect(s.refund(40)).rejects.toThrow();
    s.next.push({ status: 200, body: { id: 're_x', status: 'failed' } });
    expect(await s.refund(40)).toMatchObject({ status: 'failed' });
    expect(listRefunds(s.ctx, s.inv.id).map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(getInvoice(s.ctx, s.inv.id)).toMatchObject({ paidCents: 10000, creditedCents: 0 });
    s.noIntent();
    await expect(s.refund(40)).rejects.toThrow('Refund it in Stripe');
  });

  it('needs a person with the right, a yes, and a card payment', async () => {
    const s = setup();
    const staff = createUser(s.ctx, {
      name: 'Pat',
      email: 'pat@bloom.example',
      password: 'correct horse battery',
      role: 'staff',
    });
    const input = { paymentId: s.paymentId, amount: 5, confirm: true as const };
    await expect(refundPayment(s.ctx, staff, input, s.fetchImpl)).rejects.toThrow();
    for (const kind of ['ai', 'automation'] as const) {
      const ctx = { ...s.ctx, actor: { kind } } as unknown as typeof s.ctx;
      await expect(refundPayment(ctx, s.owner, input, s.fetchImpl)).rejects.toThrow(
        'Only a person',
      );
    }
    await expect(
      refundPayment(s.ctx, s.owner, { ...input, confirm: false as never }, s.fetchImpl),
    ).rejects.toThrow('confirm the refund');
    await expect(
      refundPayment(s.ctx, s.owner, { ...input, paymentId: 'x' }, s.fetchImpl),
    ).rejects.toThrow('not found');
    await expect(finishRefund(s.ctx, s.owner, 'x', s.fetchImpl)).rejects.toThrow('not found');
    s.ctx.db.prepare("UPDATE payments SET method = 'cash'").run();
    await expect(s.refund(5)).rejects.toThrow('Only card payments');
    expect(s.keys).toEqual([]);
  });

  it('gives whole amounts only in a currency without cents', async () => {
    const s = setup('JPY');
    await expect(s.refund(5.5)).rejects.toThrow('no cents');
    await s.refund(5);
    expect([...s.sent.values()][0]?.amount).toBe(5);
  });
});

it('no AI tool or automation action can refund', () => {
  const names = [
    ...aiTools().map((t) => t.name),
    ...builtInActions()
      .list()
      .map((a) => a.name),
  ];
  expect(names.length).toBeGreaterThan(10);
  expect(names.filter((n) => /refund/i.test(n))).toEqual([]);
});

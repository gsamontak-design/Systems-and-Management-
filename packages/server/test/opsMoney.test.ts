import { describe, expect, it } from 'vitest';
import {
  saveSettings,
  saveStripeAccount,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import { owner, teammate } from './kit.js';

function fakeMail() {
  const sent: OutgoingEmail[] = [];
  const email: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
    },
  };
  return { sent, email };
}

/** Answers the one Stripe call a new payment link needs. */
const stripe = ((input: string, init: RequestInit) => {
  const url = new URL(input);
  if (init.method === 'POST' && url.pathname === '/v1/payment_links') {
    return Promise.resolve(
      new Response(JSON.stringify({ id: 'plink_1', url: 'https://buy.stripe.com/plink_1' }), {
        status: 200,
      }),
    );
  }
  return Promise.resolve(new Response('{}', { status: 404 }));
}) as typeof fetch;

describe('app API: money area', () => {
  it('products: add, find, change and retire', async () => {
    const { ok, call } = await owner();
    const p = await ok<{ id: string; unitPriceCents: number }>('createProduct', {
      product: { name: 'Wedding bouquet', sku: 'WB-1', unitPrice: 120, taxPercent: 20 },
    });
    expect(p.unitPriceCents).toBe(12_000);
    expect(await ok<{ id: string }[]>('products', { search: 'WB-' })).toEqual([
      expect.objectContaining({ id: p.id }),
    ]);
    await ok('updateProduct', { id: p.id, patch: { unitPrice: 130, active: false } });
    expect(await ok<{ id: string }[]>('products')).not.toContainEqual(
      expect.objectContaining({ id: p.id }),
    );
    expect(await ok('products', { includeInactive: true })).toContainEqual(
      expect.objectContaining({ id: p.id, unitPriceCents: 13_000, active: false }),
    );
    expect((await call('createProduct', { product: { name: 'x' } })).status).toBe(400);
  });

  it('quotes: draft, change, send, accept, turn into an invoice', async () => {
    const mail = fakeMail();
    const { ok, call, ids, ctx } = await owner({ channels: { email: mail.email } });
    const q = await ok<{ id: string; totalCents: number; status: string }>('createQuote', {
      quote: {
        title: 'Wedding flowers',
        contactId: ids.ann,
        lines: [{ name: 'Bouquet', quantity: 2, unitPrice: 50 }],
      },
    });
    expect(q.status).toBe('draft');
    await ok('updateQuote', {
      id: q.id,
      patch: { lines: [{ name: 'Bouquet', quantity: 3, unitPrice: 50 }] },
    });
    expect(
      (await ok<{ quote: { totalCents: number } }>('quote', { id: q.id })).quote.totalCents,
    ).toBeGreaterThanOrEqual(15_000);
    expect((await ok<{ link: string | null }>('quote', { id: q.id })).link).toBeNull();
    saveSettings(ctx, { publicBaseUrl: 'https://bloom.example' });
    expect((await ok<{ link: string }>('quote', { id: q.id })).link).toMatch(
      /^https:\/\/bloom\.example\/q\//,
    );
    expect((await call('invoiceFromQuote', { id: q.id })).status).toBe(409);
    await ok('sendQuote', { id: q.id });
    expect(mail.sent).toHaveLength(1);
    expect((await call('decideQuote', { id: q.id, decision: 'maybe' })).status).toBe(400);
    const decided = await ok<{ status: string; decidedBy: string }>('decideQuote', {
      id: q.id,
      decision: 'accepted',
      note: 'Phoned to say yes',
    });
    expect(decided).toMatchObject({ status: 'accepted', decidedBy: 'Sam' });
    const inv = await ok<{ quoteId: string; status: string }>('invoiceFromQuote', { id: q.id });
    expect(inv).toMatchObject({ quoteId: q.id, status: 'draft' });
    expect(await ok('quotes', { status: 'accepted' })).toContainEqual(
      expect.objectContaining({ id: q.id }),
    );
    const spare = await ok<{ id: string }>('createQuote', {
      quote: { title: 'Spare', lines: [{ name: 'x', quantity: 1, unitPrice: 1 }] },
    });
    await ok('deleteQuote', { id: spare.id });
    expect((await call('quote', { id: spare.id })).status).toBe(404);
  });

  it('quote approvals: staff ask, only admins and owners decide, then it can be sent', async () => {
    const mail = fakeMail();
    const { ok, call, ids, ctx, base } = await owner({ channels: { email: mail.email } });
    expect(await ok('approvalRule')).toEqual({ maxDiscountPercent: null, maxTotal: null });
    const rule = { maxDiscountPercent: 10, maxTotal: null };
    expect(await ok('saveApprovalRule', { rule })).toEqual(rule);
    const q = await ok<{ id: string; approvalStatus: string }>('createQuote', {
      quote: {
        title: 'Big discount',
        contactId: ids.ann,
        lines: [{ name: 'Bouquet', quantity: 2, unitPrice: 50, discountPercent: 25 }],
      },
    });
    expect(q.approvalStatus).toBe('needed');
    expect((await call('sendQuote', { id: q.id })).status).toBe(409);
    const staff = await teammate(ctx, base, 'staff');
    const admin = await teammate(ctx, base, 'admin');
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await staff('saveApprovalRule', { rule })).toBe(403);
    expect(await viewer('requestQuoteApproval', { id: q.id })).toBe(403);
    expect(await staff('requestQuoteApproval', { id: q.id })).toBe(200);
    expect(await staff('decideQuoteApproval', { id: q.id, decision: 'approved' })).toBe(403);
    expect(await admin('decideQuoteApproval', { id: q.id, decision: 'maybe' })).toBe(400);
    expect(await admin('decideQuoteApproval', { id: q.id, decision: 'approved' })).toBe(200);
    const shown = await ok<{ quote: { approvalStatus: string; approvalRequestedByName: string } }>(
      'quote',
      { id: q.id },
    );
    expect(shown.quote).toMatchObject({
      approvalStatus: 'approved',
      approvalRequestedByName: 'staff',
    });
    await ok('sendQuote', { id: q.id });
    expect(mail.sent).toHaveLength(1);
  });

  it('invoices: draft, issue, send, remind, pay, void and delete', async () => {
    const mail = fakeMail();
    const { ok, call, ids } = await owner({ channels: { email: mail.email } });
    const make = () =>
      ok<{ id: string; status: string }>('createInvoice', {
        invoice: { contactId: ids.ann, lines: [{ name: 'Workshop', quantity: 1, unitPrice: 80 }] },
      });
    const inv = await make();
    await ok('updateInvoice', { id: inv.id, patch: { dueDays: 7 } });
    expect(await ok('issueInvoice', { id: inv.id })).toMatchObject({ status: 'open', dueDays: 7 });
    await ok('sendInvoice', { id: inv.id });
    await ok('sendPaymentReminder', { id: inv.id });
    expect(mail.sent).toHaveLength(2);
    expect((await call('deleteInvoice', { id: inv.id })).status).toBe(409);
    const paid = await ok<{ status: string }>('recordPayment', {
      id: inv.id,
      payment: { amount: 80, method: 'cash' },
    });
    expect(paid.status).toBe('paid');
    expect((await ok<{ payments: unknown[] }>('invoice', { id: inv.id })).payments).toHaveLength(1);
    expect((await call('voidInvoice', { id: inv.id })).status).toBe(409);

    const wrong = await make();
    expect((await call('voidInvoice', { id: wrong.id })).status).toBe(409);
    await ok('issueInvoice', { id: wrong.id });
    expect(await ok('voidInvoice', { id: wrong.id })).toMatchObject({ status: 'void' });
    const draft = await make();
    await ok('deleteInvoice', { id: draft.id });
    expect((await call('invoice', { id: draft.id })).status).toBe(404);
    expect(await ok('invoices', { status: 'void' })).toContainEqual(
      expect.objectContaining({ id: wrong.id }),
    );
  });

  it('sending needs a mailbox; card links need Stripe', async () => {
    const { ok, call, ctx, ids } = await owner({ fetch: stripe });
    const inv = await ok<{ id: string }>('createInvoice', {
      invoice: { contactId: ids.ann, lines: [{ name: 'Workshop', quantity: 1, unitPrice: 80 }] },
    });
    const noMail = await call('sendInvoice', { id: inv.id });
    expect(noMail.status).toBe(409);
    expect(noMail.body.error?.message).toContain('Connect your mailbox');
    expect((await call('createPaymentLink', { id: inv.id })).status).toBe(400);
    saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
    const linked = await ok<{ paymentLinkUrl: string; status: string }>('createPaymentLink', {
      id: inv.id,
    });
    expect(linked).toMatchObject({
      status: 'open',
      paymentLinkUrl: 'https://buy.stripe.com/plink_1',
    });
  });

  it('repeat invoices: set up, change, pause, resume, cancel', async () => {
    const { ok, call, ids } = await owner();
    const r = await ok<{ id: string; status: string; monthlyCents: number }>(
      'createRecurringInvoice',
      {
        recurring: {
          contactId: ids.ann,
          name: 'Weekly flowers',
          unit: 'week',
          lines: [{ name: 'Office flowers', quantity: 1, unitPrice: 30 }],
          startDate: '2030-01-07',
        },
      },
    );
    expect(r.status).toBe('active');
    const list = await ok<{ items: unknown[]; revenue: { monthlyCents: number }[] }>(
      'recurringInvoices',
    );
    expect(list.items).toContainEqual(expect.objectContaining({ id: r.id }));
    expect(list.revenue[0]?.monthlyCents).toBeGreaterThanOrEqual(r.monthlyCents);
    await ok('updateRecurringInvoice', { id: r.id, patch: { name: 'Office flowers' } });
    expect(await ok('pauseRecurringInvoice', { id: r.id })).toMatchObject({ status: 'paused' });
    expect(await ok('recurringInvoices', { status: 'paused' })).toMatchObject({
      items: [expect.objectContaining({ id: r.id })],
    });
    expect(await ok('resumeRecurringInvoice', { id: r.id })).toMatchObject({ status: 'active' });
    expect(await ok('cancelRecurringInvoice', { id: r.id })).toMatchObject({
      status: 'cancelled',
    });
    expect(
      await ok<{ recurring: { name: string }; invoices: unknown[] }>('recurringInvoice', {
        id: r.id,
      }),
    ).toMatchObject({ recurring: { name: 'Office flowers' }, invoices: [] });
    expect((await call('recurringInvoices', { status: 'odd' })).status).toBe(400);
  });

  it('currencies: rates by hand or fetched, deal board and deal page in the home currency', async () => {
    const rates = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify([{ date: '2026-12-02', base: 'GBP', quote: 'EUR', rate: 0.8 }]),
        ),
      )) as typeof fetch;
    const { ok, call } = await owner({ fetch: rates });
    expect(await ok('currencies')).toMatchObject({ home: 'GBP', rates: [], missing: [] });
    const deal = await ok<{ id: string; pipelineId: string }>('createDeal', {
      deal: { name: 'Paris', amount: 80, currency: 'EUR' },
    });
    expect(await ok('currencies')).toMatchObject({ missing: ['EUR'] });
    expect(await ok('fetchExchangeRates', {})).toMatchObject({ updated: ['EUR'] });
    expect(await ok('dealPage', { id: deal.id })).toMatchObject({
      home: { currency: 'GBP', amountCents: 10_000 },
    });
    const board = await ok<{ home: { amountCents: number } }[]>('pipelineSummary', {
      pipelineId: deal.pipelineId,
    });
    expect(board.reduce((n, s) => n + s.home.amountCents, 0)).toBe(10_000);
    await ok('setExchangeRate', { rate: { currency: 'USD', rate: 0.75 } });
    expect(await ok('rateHistory', { currency: 'USD' })).toMatchObject([{ rate: 0.75 }]);
    expect(await ok('setRatesAutoUpdate', { on: true })).toMatchObject({ autoUpdate: true });
    expect(await ok('removeExchangeRate', { currency: 'USD' })).toMatchObject({
      rates: [{ currency: 'EUR' }],
    });
    expect((await call('setExchangeRate', { rate: { currency: 'GBP', rate: 1 } })).status).toBe(
      400,
    );
  });
});

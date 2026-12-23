import { request } from 'node:http';
import { expect, it } from 'vitest';
import {
  createContact,
  createInvoice,
  createProduct,
  createQuote,
  getQuote,
  issueInvoice,
  listPayments,
  quoteLink,
  recordPayment,
  saveSettings,
  saveStripeAccount,
  sendQuote,
  type OutgoingEmail,
} from '@sam/core';
import { owner, teammate } from './kit.js';

const transport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };
const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 High Street',
  publicBaseUrl: 'https://bloom.example',
  defaultCurrency: 'GBP',
};

/** Asks the local server as if through a public address. */
const as = (host: string, url: string) =>
  new Promise<number>((resolve, reject) => {
    request(url, { headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on('error', reject)
      .end();
  });

it('the local quote page lets the customer pick, and knows who opened it', async () => {
  const { ctx, base, ok } = await owner();
  saveSettings(ctx, BUSINESS);
  const ann = createContact(ctx, { email: 'ann@x.example' });
  const q = createQuote(ctx, {
    title: 'Garden',
    contactId: ann.id,
    lines: [
      { name: 'Design', quantity: 1, unitPrice: 100 },
      { name: 'Lights', quantity: 1, unitPrice: 30, optional: true },
    ],
  });
  await sendQuote(ctx, transport, q.id);
  const url = `${base}/q/${quoteLink(ctx, q)?.split('/q/')[1] ?? ''}`;
  const lights = q.lines[1]?.id ?? '';
  const post = async (fields: Record<string, string>) => {
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams(fields) });
    return { status: res.status, text: await res.text() };
  };
  expect(await (await fetch(`${url}?preview=1`)).text()).toContain('This is a preview');
  expect(await (await fetch(url)).text()).toContain('Total: £100.00');
  // The seller's own computer doesn't count; a public address does.
  await fetch(`${url}/seen`);
  expect(getQuote(ctx, q.id).openedAt).toBeNull();
  expect(await as('bloom.example', `${url}/seen`)).toBe(200);
  expect(getQuote(ctx, q.id).openedAt).not.toBeNull();
  expect(await as('bloom.example', `${base}/q/bad.token/seen`)).toBe(200);

  const pick = { 'pick[]': lights, name: 'Ann' };
  expect((await post({ ...pick, decision: 'update' })).text).toContain('Total: £130.00');
  expect((await post({ 'pick[]': lights, decision: 'accept' })).status).toBe(400);
  const again = await post({ ...pick, decision: 'accept', shown: '10000' });
  expect(again.text).toContain('total has changed');
  expect(getQuote(ctx, q.id).status).toBe('sent');
  const done = await post({ ...pick, decision: 'accept', shown: '13000' });
  expect(done.text).toContain('Thank you, Ann');
  expect(getQuote(ctx, q.id)).toMatchObject({ status: 'accepted', totalCents: 13000 });
  expect(await ok('quote', { id: q.id })).toMatchObject({ quote: { totalCents: 13000 } });
});

it('stages, templates, choices, statements, reports, late fees and renewals', async () => {
  const mails: OutgoingEmail[] = [];
  const { ctx, ok, call, raw, base } = await owner({
    channels: {
      email: {
        send: (e: OutgoingEmail) => {
          mails.push(e);
          return Promise.resolve({ providerMessageId: 'p' });
        },
      },
    },
  });
  saveSettings(ctx, BUSINESS);
  const ann = createContact(ctx, { email: 'ann@x.example' });
  const vase = createProduct(ctx, { name: 'Vase', unitPrice: 20, cost: 5, taxPercent: 20 });
  const quote = await ok<{ id: string; lines: { id: string }[] }>('createQuote', {
    quote: {
      title: 'Garden',
      contactId: ann.id,
      lines: [
        { productId: vase.id, quantity: 2 },
        { name: 'Lights', quantity: 1, unitPrice: 30, optional: true },
      ],
    },
  });
  await ok('sendQuote', { id: quote.id });
  expect(mails[0]?.text).toContain('Choose what you want');
  await ok('decideQuote', { id: quote.id, decision: 'accepted', picks: [quote.lines[1]?.id] });
  const of = { quoteId: quote.id };
  const stages = await ok<{ id: string; totalCents: number }[]>('savePaymentStages', {
    of,
    stages: [
      { name: 'Deposit', percent: 30 },
      { name: 'Rest', percent: 70 },
    ],
  });
  expect(stages.reduce((n, s) => n + s.totalCents, 0)).toBe(7800);
  const inv = await ok<{ id: string }>('invoiceStage', { id: stages[1]?.id });
  expect(await ok('stockShortages', { id: inv.id })).toEqual([]);
  await ok('issueInvoice', { id: inv.id });
  expect(await ok<unknown[]>('paymentStages', { of })).toHaveLength(2);
  expect((await call('paymentStages', { of: { nope: 1 } })).status).toBe(400);

  const t = await ok<{ id: string }>('saveQuoteAsTemplate', { id: quote.id, name: 'Garden' });
  expect(await ok<unknown[]>('quoteTemplates')).toHaveLength(1);
  expect(await ok('quoteFromTemplate', { id: t.id, to: { title: 'New' } })).toMatchObject({
    title: 'New',
  });
  await ok('deleteQuoteTemplate', { id: t.id });

  expect(await ok('taxReport', { period: { period: 'all_time' } })).toMatchObject({
    totals: [{ currency: 'GBP' }],
  });
  expect(await ok('taxReport')).toHaveProperty('from');
  const csv = await raw('taxReportCsv', { period: { period: 'all_time' } });
  expect(await csv.text()).toContain('GBP');
  expect(await ok('productProfit', { period: { period: 'all_time' } })).toMatchObject({
    rows: [{ name: 'Vase', quantity: 2, costCents: 1000 }],
  });

  const who = { of: { contactId: ann.id } };
  expect(await ok('customerStatement', who)).toMatchObject({ sections: [{ currency: 'GBP' }] });
  const pdf = Buffer.from(await (await raw('statementPdf', who)).arrayBuffer());
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  await ok('sendStatement', { ...who, contactId: ann.id });
  expect(mails.at(-1)?.attachments?.[0]?.filename).toMatch(/\.pdf$/);

  const rule = { on: true, kind: 'fixed', amount: 5 };
  expect(await ok('saveLateFeeRule', { rule })).toMatchObject({ on: true, amount: 5 });
  expect(await ok('lateFeeRule')).toMatchObject({ on: true });
  expect(await ok('lateFees', { id: inv.id })).toEqual([]);

  const deal = await ok<{ id: string }>('createDeal', { deal: { name: 'Care' } });
  const d = { of: { dealId: deal.id } };
  const r = await ok<{ id: string }>('saveRenewal', { ...d, renewal: { months: 12 } });
  expect(await ok('renewal', d)).toMatchObject({ status: 'waiting' });
  expect(await ok<unknown[]>('renewals')).toHaveLength(1);
  expect(await ok('makeRenewalNow', { id: r.id })).toMatchObject({ status: 'waiting' });
  expect(await ok('saveRenewal', { ...d, renewal: null })).toBeNull();

  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('saveLateFeeRule', { rule })).toBe(403);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('invoiceStage', { id: 'x' })).toBe(403);
  expect(await viewer('renewals')).toBe(200);
});

it('refunds only for an admin or owner, with a yes', async () => {
  const posted: string[] = [];
  const { ctx, ok, call, base } = await owner({
    fetch: ((input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      if (init.method === 'POST') posted.push(path);
      const body = path.startsWith('/v1/checkout')
        ? { payment_intent: 'pi_1' }
        : { id: 're_1', status: 'succeeded' };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as unknown as typeof fetch,
  });
  saveSettings(ctx, BUSINESS);
  saveStripeAccount(ctx, { secretKey: 'sk_test_abcdefghijklmnop' });
  const inv = createInvoice(ctx, { lines: [{ name: 'A', quantity: 1, unitPrice: 50 }] });
  issueInvoice(ctx, inv.id);
  recordPayment(ctx, inv.id, { amount: 50, method: 'stripe', reference: 'cs_1' });
  const paymentId = listPayments(ctx, inv.id)[0]?.id;
  const args = { id: inv.id, refund: { paymentId, amount: 20, confirm: true } };
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('refundPayment', args)).toBe(403);
  expect(await staff('finishRefund', { id: 'x' })).toBe(403);
  expect((await call('refundPayment', { ...args, refund: { paymentId, amount: 20 } })).status).toBe(
    400,
  );
  expect(posted).toEqual([]);
  const done = await ok<{ id: string }>('refundPayment', args);
  expect(done).toMatchObject({ status: 'done' });
  expect(await ok('finishRefund', { id: done.id })).toMatchObject({ status: 'done' });
  expect(await ok<unknown[]>('refunds', { id: inv.id })).toHaveLength(1);
  expect(posted).toEqual(['/v1/refunds']);
});

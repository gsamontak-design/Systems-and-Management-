import { expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createDeal,
  createProduct,
  ensureDefaultPipeline,
  moveDeal,
  recordEvent,
} from '@sam/core';
import { owner, teammate } from './kit.js';

interface Doc {
  id: string;
  number: number;
  lines: { id: string; unitPriceCents: number }[];
}

it('prices a line from the company’s own list, and lets a person type over it', async () => {
  const { ctx, ok, call, base } = await owner();
  const vase = createProduct(ctx, { name: 'Vase', unitPrice: 10, currency: 'USD' });
  const list = await ok<{ id: string }>('savePriceList', {
    priceList: {
      name: 'Trade',
      currency: 'USD',
      prices: [
        { productId: vase.id, unitPrice: 8 },
        { productId: vase.id, minQuantity: 10, unitPrice: 6 },
      ],
    },
  });
  const company = createCompany(ctx, { name: 'Shop', priceListId: list.id });
  const ann = createContact(ctx, { email: 'ann@shop.example', companyId: company.id });
  expect(
    await ok('priceFor', { productId: vase.id, quantity: 12, contactId: ann.id, currency: 'USD' }),
  ).toEqual(expect.objectContaining({ unitPriceCents: 600, priceList: 'Trade' }));
  const made = await ok<Doc>('createInvoice', {
    invoice: {
      contactId: ann.id,
      currency: 'USD',
      lines: [
        { productId: vase.id, quantity: 1 },
        { productId: vase.id, quantity: 1, unitPrice: 7.5 },
      ],
    },
  });
  expect(made.lines.map((l) => l.unitPriceCents)).toEqual([800, 750]);
  expect(await ok<unknown[]>('priceLists')).toHaveLength(1);
  expect((await call('savePriceList', { priceList: { name: '' } })).status).toBe(400);
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('savePriceList', { priceList: { name: 'x' } })).toBe(403);
  expect(await staff('priceLists')).toBe(200);
  await ok('deletePriceList', { id: list.id });
  expect(await ok('priceLists')).toEqual([]);
});

it('credits an invoice and sends PDFs of all three documents', async () => {
  const { ctx, ok, call, raw, base } = await owner();
  const ann = createContact(ctx, { email: 'ann@x.example' });
  const doc = {
    contactId: ann.id,
    currency: 'EUR',
    lines: [{ name: 'Rosé', quantity: 1, unitPrice: 50 }],
  };
  const invoice = await ok<Doc>('createInvoice', { invoice: doc });
  expect((await call('createCreditNote', { invoiceId: invoice.id })).status).not.toBe(200);
  await ok('issueInvoice', { id: invoice.id });
  const note = await ok<{ id: string }>('createCreditNote', {
    invoiceId: invoice.id,
    creditNote: { amount: 20, reason: 'Two broken' },
  });
  const over = await call('createCreditNote', {
    invoiceId: invoice.id,
    creditNote: { amount: 40 },
  });
  expect(over.status).toBe(400);
  expect(await ok<unknown[]>('creditNotes', { invoiceId: invoice.id })).toHaveLength(1);
  expect(await ok<unknown[]>('creditNotes')).toHaveLength(1);
  const { invoice: after } = await ok<{ invoice: { balanceCents: number; totalCents: number } }>(
    'invoice',
    { id: invoice.id },
  );
  expect(after).toMatchObject({ totalCents: 5000, balanceCents: 3000 });

  const quote = await ok<Doc>('createQuote', { quote: { ...doc, title: 'Café' } });
  for (const [op, id] of [
    ['quotePdf', quote.id],
    ['invoicePdf', invoice.id],
    ['creditNotePdf', note.id],
  ] as const) {
    const res = await raw(op, { id });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('.pdf');
    expect(
      Buffer.from(await res.arrayBuffer())
        .subarray(0, 5)
        .toString(),
    ).toBe('%PDF-');
  }
  expect((await raw('invoicePdf', { id: 'nope' })).status).toBe(404);
  const viewer = await teammate(ctx, base, 'viewer');
  expect(await viewer('createCreditNote', { invoiceId: invoice.id })).toBe(403);
  expect(await viewer('invoicePdf', { id: invoice.id })).toBe(200);
});

it('takes an accepted quote through an order to its invoices', async () => {
  const { ctx, ok, call } = await owner();
  const ann = createContact(ctx, { email: 'ann@x.example' });
  const quote = await ok<Doc>('createQuote', {
    quote: {
      title: 'Tables',
      contactId: ann.id,
      lines: [{ name: 'T', quantity: 4, unitPrice: 5 }],
    },
  });
  expect((await call('orderFromQuote', { id: quote.id })).status).not.toBe(200);
  ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(quote.id);
  await ok('decideQuote', { id: quote.id, decision: 'accepted' });
  const order = await ok<Doc>('orderFromQuote', { id: quote.id });
  expect(await ok('orderFromQuote', { id: quote.id })).toMatchObject({ id: order.id });
  expect(await ok('quote', { id: quote.id })).toMatchObject({ orderId: order.id });
  const line = order.lines[0]?.id;
  const part = await ok('setDelivered', { id: order.id, lines: [{ lineId: line, quantity: 1 }] });
  expect(part).toMatchObject({ status: 'part_delivered' });
  await ok('invoiceOrder', { id: order.id, lines: [{ lineId: line, quantity: 1 }] });
  await ok('invoiceOrder', { id: order.id });
  expect((await call('invoiceOrder', { id: order.id })).status).not.toBe(200);
  expect(await ok<{ invoices: unknown[] }>('salesOrder', { id: order.id })).toMatchObject({
    invoices: [{}, {}],
  });
  expect(await ok<unknown[]>('salesOrders')).toHaveLength(1);
  expect(await ok('cancelSalesOrder', { id: order.id })).toMatchObject({ status: 'cancelled' });
});

it('shares a deal’s credit and scores it', async () => {
  const { ctx, ok, call, base } = await owner();
  await teammate(ctx, base, 'staff');
  const { members } = await ok<{ members: { id: string }[] }>('teamMembers');
  const deal = createDeal(ctx, { name: 'Big', amount: 100 });
  const shares = members.map((m, i) => ({ userId: m.id, percent: i === 0 ? 70 : 30 }));
  await ok('saveDealSplit', { id: deal.id, shares });
  expect(await ok<unknown[]>('dealSplit', { id: deal.id })).toHaveLength(2);
  const wrong = await call('saveDealSplit', { id: deal.id, shares: shares.slice(1) });
  expect(wrong.status).toBe(400);
  expect(await ok('dealScore', { id: deal.id })).toMatchObject({ score: null });
});

it('gives new people an owner by territory, and shows a reapply before doing it', async () => {
  const { ctx, ok, call, base } = await owner();
  const me = (await ok<{ meId: string }>('teamMembers')).meId;
  const before = createContact(ctx, { email: 'old@x.example', country: 'France' });
  const territory = { name: 'France', ownerId: me, rules: { countries: ['France'] } };
  expect(await ok('previewTerritory', { rules: territory.rules })).toMatchObject({ contacts: 1 });
  const made = await ok<{ id: string }>('saveTerritory', { territory });
  await ok('saveTerritory', { id: made.id, territory });
  await ok('orderTerritories', { ids: [made.id] });
  expect(createContact(ctx, { email: 'new@x.example', country: 'France' }).ownerId).toBe(me);
  const plan = await ok<{ total: number }>('previewReapply', { unownedOnly: true });
  expect(plan.total).toBe(1);
  expect((await call('reapplyTerritories', { unownedOnly: true, expected: 5 })).status).toBe(409);
  await ok('reapplyTerritories', { unownedOnly: true, expected: 1 });
  expect(await ok('contact', { id: before.id })).toMatchObject({ contact: { ownerId: me } });
  expect(await (await teammate(ctx, base, 'staff'))('territories')).toBe(403);
  await ok('deleteTerritory', { id: made.id });
  expect(await ok('territories')).toEqual([]);
  expect((await call('orderTerritories')).status).toBe(200);
});

it('holds back a record until its needed details are filled in', async () => {
  const { ok, call } = await owner();
  await ok('saveEntryRules', { rules: { contact: { customer: ['phone'] }, company: ['domain'] } });
  expect(await ok('entryRules')).toMatchObject({ company: ['domain'] });
  const r = await call('createContact', {
    contact: { email: 'a@x.example', lifecycleStage: 'customer' },
  });
  expect(r.status).toBe(400);
  expect(r.body.error?.message).toMatch(/phone/i);
  expect((await call('createCompany', { company: { name: 'Shop' } })).status).toBe(400);
});

it('counts people through the funnel', async () => {
  const { ctx, ok, call } = await owner();
  const ann = createContact(ctx, { email: 'ann@x.example' });
  recordEvent(ctx, { type: 'page.viewed', contactId: ann.id });
  const won = ensureDefaultPipeline(ctx).stages.find((s) => s.outcome === 'won');
  const deal = createDeal(ctx, { name: 'Gala', contactId: ann.id });
  moveDeal(ctx, deal.id, won?.id ?? '');
  const report = await ok<{ rows: { step: string; people: number }[] }>('funnelReport', {
    steps: ['deal', 'won'],
    period: { period: 'this_month' },
  });
  expect(report.rows.map((r) => r.step)).toEqual(['deal', 'won']);
  expect((await call('funnelReport', { steps: ['nope'] })).status).toBe(400);
});

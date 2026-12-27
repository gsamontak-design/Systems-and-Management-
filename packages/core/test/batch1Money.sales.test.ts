import { describe, expect, it } from 'vitest';
import {
  cancelOrder,
  choicesHtml,
  answerQuote,
  createContact,
  createCreditNote,
  createInvoice,
  createProduct,
  createQuote,
  decideQuote,
  deleteInvoice,
  deleteQuoteTemplate,
  formatMoney,
  getInvoice,
  getOrder,
  getQuote,
  invoiceFromQuote,
  invoiceOrder,
  invoiceStage,
  issueInvoice,
  listNotifications,
  listQuoteTemplates,
  listStages,
  orderFromQuote,
  productProfit,
  quoteFromTemplate,
  quoteLink,
  quotePageOf,
  quotePdf,
  recordQuoteOpened,
  recordStockMovement,
  saveQuoteAsTemplate,
  saveSettings,
  saveStages,
  saveStockSettings,
  sendQuote,
  getStock,
  stockMovements,
  stockShortages,
  updateInvoice,
  updateProduct,
  updateQuote,
  voidInvoice,
  type QuoteInput,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx, type TestCtx } from './helpers.js';

const vase = (ctx: TestCtx, count = 10) => {
  const p = createProduct(ctx, { name: 'Vase', unitPrice: 20, taxPercent: 20, cost: 12 });
  saveStockSettings(ctx, p.id, { tracked: true });
  recordStockMovement(ctx, { productId: p.id, reason: 'counted', quantity: count });
  return p;
};
const have = (ctx: TestCtx, id: string) => getStock(ctx, id).onHand;
const accepted = (ctx: TestCtx, quote: QuoteInput) => {
  const q = createQuote(ctx, quote);
  ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q.id);
  return decideQuote(ctx, q.id, { decision: 'accepted', by: 'Ann' });
};
const text = (b: Buffer) => b.toString('latin1');

describe('stock follows invoices', () => {
  it('takes stock once on issuing, and puts it back on voiding', () => {
    const ctx = makeCtx();
    const p = vase(ctx);
    const inv = createInvoice(ctx, { lines: [{ productId: p.id, quantity: 3 }] });
    expect(have(ctx, p.id)).toBe(10);
    issueInvoice(ctx, inv.id);
    issueInvoice(ctx, inv.id);
    expect(have(ctx, p.id)).toBe(7);
    expect(stockMovements(ctx, p.id)[0]).toMatchObject({ quantity: -3, invoiceNumber: inv.number });
    voidInvoice(ctx, inv.id);
    expect(have(ctx, p.id)).toBe(10);
  });

  it('warns but does not block when it goes below zero, and ignores uncounted products', () => {
    const ctx = makeCtx();
    const p = vase(ctx, 1);
    const free = createProduct(ctx, { name: 'Advice', unitPrice: 50 });
    const inv = createInvoice(ctx, {
      lines: [
        { productId: p.id, quantity: 2.5 },
        { productId: free.id, quantity: 9 },
      ],
    });
    expect(stockShortages(ctx, inv.id)).toEqual([
      { productId: p.id, name: 'Vase', onHand: 1, needed: 3 },
    ]);
    issueInvoice(ctx, inv.id);
    expect(have(ctx, p.id)).toBe(-2);
    expect(stockMovements(ctx, free.id)).toEqual([]);
  });

  it('puts credited items back only when they came back, and never more than it took', () => {
    const ctx = makeCtx();
    const p = vase(ctx);
    const inv = createInvoice(ctx, { lines: [{ productId: p.id, quantity: 4 }] });
    issueInvoice(ctx, inv.id);
    const line = inv.lines[0]?.id ?? '';
    createCreditNote(ctx, inv.id, { lines: [{ lineId: line, quantity: 1 }], restock: false });
    expect(have(ctx, p.id)).toBe(6);
    createCreditNote(ctx, inv.id, { lines: [{ lineId: line, quantity: 1 }] });
    expect(have(ctx, p.id)).toBe(7);
    createCreditNote(ctx, inv.id, { amount: 1 });
    expect(have(ctx, p.id)).toBe(7);
    createCreditNote(ctx, inv.id, {});
    expect(have(ctx, p.id)).toBeLessThanOrEqual(10);
  });

  it('leaves stock alone for an invoice issued before SAM did this', () => {
    const ctx = makeCtx();
    const p = vase(ctx);
    const inv = createInvoice(ctx, { lines: [{ productId: p.id, quantity: 4 }] });
    ctx.db
      .prepare("UPDATE invoices SET status = 'open', issue_date = '2026-01-01' WHERE id = ?")
      .run(inv.id);
    voidInvoice(ctx, inv.id);
    expect(have(ctx, p.id)).toBe(10);
  });

  it('counts an order invoiced in two parts once in all', () => {
    const ctx = makeCtx();
    const p = vase(ctx);
    const q = accepted(ctx, { title: 'V', lines: [{ productId: p.id, quantity: 5 }] });
    const o = orderFromQuote(ctx, q.id);
    const lineId = o.lines[0]?.id ?? '';
    issueInvoice(ctx, invoiceOrder(ctx, o.id, { lines: [{ lineId, quantity: 2 }] }).id);
    expect(have(ctx, p.id)).toBe(8);
    issueInvoice(ctx, invoiceOrder(ctx, o.id).id);
    expect(have(ctx, p.id)).toBe(5);
  });
});

describe('payment stages', () => {
  const lines = [
    { name: 'Work', quantity: 1, unitPrice: 333.33, taxPercent: 20 },
    { name: 'Book', quantity: 1, unitPrice: 0.05, taxPercent: 5 },
    { name: 'Trip', quantity: 1, unitPrice: 10.01 },
  ];
  it('splits an accepted quote to the cent, one invoice for each stage', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'ann@x.example' });
    const draft = createQuote(ctx, { title: 'Job', contactId: c.id, lines });
    const [first] = saveStages(ctx, { quoteId: draft.id }, [
      { name: 'Deposit', percent: 33.33 },
      { name: 'Middle', percent: 33.33 },
      { name: 'End', percent: 33.34 },
    ]);
    expect(() => invoiceStage(ctx, first?.id ?? '')).toThrow("hasn't been accepted");
    ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(draft.id);
    decideQuote(ctx, draft.id, { decision: 'accepted', by: 'Ann' });
    const made = listStages(ctx, { quoteId: draft.id }).map((s) => {
      const inv = invoiceStage(ctx, s.id);
      expect(inv.totalCents).toBe(s.totalCents);
      expect(invoiceStage(ctx, s.id).id).toBe(inv.id);
      return issueInvoice(ctx, inv.id);
    });
    expect(made.reduce((n, i) => n + i.totalCents, 0)).toBe(draft.totalCents);
    expect(made.reduce((n, i) => n + i.taxCents, 0)).toBe(draft.taxCents);
    expect(() => saveStages(ctx, { quoteId: draft.id }, [])).toThrow('already invoiced');
    expect(() => invoiceFromQuote(ctx, draft.id)).toThrow();
    expect(() => orderFromQuote(ctx, draft.id)).toThrow();
    // Voiding one lets it be made again.
    voidInvoice(ctx, made[0]?.id ?? '');
    const again = listStages(ctx, { quoteId: draft.id })[0];
    expect(again?.invoice).toBeNull();
    expect(invoiceStage(ctx, again?.id ?? '').id).not.toBe(made[0]?.id);
  });

  it('keeps a stage’s exact amounts when its draft is edited in other ways', () => {
    const ctx = makeCtx();
    const q = accepted(ctx, { title: 'Job', lines });
    saveStages(ctx, { quoteId: q.id }, [
      { name: 'A', percent: 50 },
      { name: 'B', percent: 50 },
    ]);
    const inv = invoiceStage(ctx, listStages(ctx, { quoteId: q.id })[0]?.id ?? '');
    expect(updateInvoice(ctx, inv.id, { notes: 'Thanks' }).totalCents).toBe(inv.totalCents);
    deleteInvoice(ctx, inv.id);
    expect(listStages(ctx, { quoteId: q.id })[0]?.invoice).toBeNull();
    expect(saveStages(ctx, { quoteId: q.id }, [])).toEqual([]);
    expect(invoiceFromQuote(ctx, q.id).totalCents).toBe(q.totalCents);
  });

  it('refuses stages that do not make sense', () => {
    const ctx = makeCtx();
    const q = accepted(ctx, { title: 'Job', lines });
    const of = { quoteId: q.id };
    expect(() => saveStages(ctx, of, [{ name: 'All', percent: 100 }])).toThrow('two stages');
    expect(() =>
      saveStages(ctx, of, [
        { name: 'A', percent: 30 },
        { name: 'B', percent: 60 },
      ]),
    ).toThrow('100%');
    expect(() => invoiceStage(ctx, 'nope')).toThrow('not found');
    invoiceFromQuote(ctx, q.id);
    const half = [
      { name: 'A', percent: 50 },
      { name: 'B', percent: 50 },
    ];
    expect(() => saveStages(ctx, of, half)).toThrow('already has an invoice');
    const free = accepted(ctx, {
      title: 'Gift',
      lines: [{ name: 'Hug', quantity: 1, unitPrice: 0 }],
    });
    const [a] = saveStages(ctx, { quoteId: free.id }, half);
    expect(() => invoiceStage(ctx, a?.id ?? '')).toThrow('nothing to pay');
    const gone = orderFromQuote(ctx, accepted(ctx, { title: 'Gone', lines }).id);
    const [first] = saveStages(ctx, { orderId: gone.id }, half);
    cancelOrder(ctx, gone.id);
    expect(() => invoiceStage(ctx, first?.id ?? '')).toThrow('was cancelled');
    const billed = orderFromQuote(ctx, accepted(ctx, { title: 'Billed', lines }).id);
    invoiceOrder(ctx, billed.id);
    expect(() => saveStages(ctx, { orderId: billed.id }, half)).toThrow('already has an invoice');
  });

  it('moves with the quote to its order, and takes stock with the last stage only', () => {
    const ctx = makeCtx();
    const p = vase(ctx);
    const q = accepted(ctx, { title: 'V', lines: [{ productId: p.id, quantity: 5 }] });
    saveStages(ctx, { quoteId: q.id }, [
      { name: 'Deposit', percent: 30 },
      { name: 'Rest', percent: 70 },
    ]);
    const o = orderFromQuote(ctx, q.id);
    const of = { orderId: o.id };
    const [a, b] = listStages(ctx, of);
    expect(listStages(ctx, { quoteId: q.id })).toEqual([]);
    expect(() => invoiceOrder(ctx, o.id)).toThrow();
    issueInvoice(ctx, invoiceStage(ctx, a?.id ?? '').id);
    expect(have(ctx, p.id)).toBe(10);
    const last = issueInvoice(ctx, invoiceStage(ctx, b?.id ?? '').id);
    expect(have(ctx, p.id)).toBe(5);
    expect((a?.totalCents ?? 0) + last.totalCents).toBe(getOrder(ctx, o.id).totalCents);
    expect(productProfit(ctx).rows).toMatchObject([
      { name: 'Vase', quantity: 5, salesCents: 10000, costCents: 6000, profitCents: 4000 },
    ]);
  });
});

describe('quote templates', () => {
  it('starts a new quote with today’s product price, but keeps a typed one', () => {
    const ctx = makeCtx();
    const c = createContact(ctx, { email: 'ann@x.example' });
    const p = createProduct(ctx, { name: 'Vase', unitPrice: 20 });
    const q = createQuote(ctx, {
      title: 'Wedding',
      contactId: c.id,
      validDays: 14,
      notes: 'Thanks',
      lines: [
        { productId: p.id, quantity: 2 },
        { productId: p.id, quantity: 1, unitPrice: 5 },
        { name: 'Ribbon', quantity: 1, unitPrice: 3, optional: true },
      ],
    });
    const t = saveQuoteAsTemplate(ctx, q.id, 'Wedding basics');
    expect(t).toMatchObject({ validDays: 14, title: 'Wedding', notes: 'Thanks' });
    expect(() => saveQuoteAsTemplate(ctx, q.id, 'wedding basics')).toThrow('already a template');
    updateProduct(ctx, p.id, { unitPrice: 25 });
    const made = quoteFromTemplate(ctx, t.id, { contactId: c.id, title: 'Bea’s wedding' });
    expect(made).toMatchObject({ status: 'draft', title: 'Bea’s wedding', contactId: c.id });
    expect(made.lines.map((l) => l.unitPriceCents)).toEqual([2500, 500, 300]);
    expect(made.lines[2]?.optional).toBe(true);
    expect(quoteFromTemplate(ctx, t.id).title).toBe('Wedding');
    deleteQuoteTemplate(ctx, t.id);
    expect(listQuoteTemplates(ctx)).toEqual([]);
    expect(() => quoteFromTemplate(ctx, t.id)).toThrow('not found');
  });

  it('keeps no time limit when the quote has none', () => {
    const ctx = makeCtx();
    const q = createQuote(ctx, {
      title: 'Q',
      validDays: 0,
      lines: [{ name: 'A', quantity: 1, unitPrice: 1 }],
    });
    expect(quoteFromTemplate(ctx, saveQuoteAsTemplate(ctx, q.id, 'T').id).validUntil).toBeNull();
  });
});

const picky: QuoteInput = {
  title: 'Garden',
  lines: [
    { name: 'Design', quantity: 1, unitPrice: 100, taxPercent: 20 },
    { name: 'Lights', quantity: 2, unitPrice: 30, optional: true },
    { name: 'Silver', quantity: 1, unitPrice: 200, choice: 'Package' },
    { name: 'Gold', quantity: 1, unitPrice: 300, choice: 'Package' },
  ],
};

describe('quotes the customer picks from', () => {
  async function sent() {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const c = createContact(ctx, { email: 'ann@x.example', firstName: 'Ann' });
    const q = createQuote(ctx, { ...picky, contactId: c.id });
    let email = '';
    const transport = {
      send: (e: { text: string }) => {
        email = e.text;
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    await sendQuote(ctx, transport, q.id);
    const token = quoteLink(ctx, q)?.split('/q/')[1] ?? '';
    const [design = '', lights = '', silver = '', gold = ''] = q.lines.map((l) => l.id);
    return { ctx, c, q, email, token, design, lights, silver, gold };
  }

  it('counts only what is picked to begin with, and shows the rest apart', async () => {
    const { ctx, q, email } = await sent();
    expect(q.totalCents).toBe(12000 + 20000);
    expect(email).toContain('You can also choose');
    expect(email).toContain('2 x Lights');
    expect(quotePageOf(ctx, q).lines.map((l) => [l.name, l.cents, l.picked])).toEqual([
      ['Design', 12000, true],
      ['Lights', 6000, false],
      ['Silver', 20000, true],
      ['Gold', 30000, false],
    ]);
    expect(text(quotePdf(ctx, q.id).bytes).length).toBeGreaterThan(500);
    const plain = createQuote(ctx, {
      title: 'P',
      lines: [{ name: 'A', quantity: 1, unitPrice: 1 }],
    });
    expect(quotePageOf(ctx, plain).lines).toMatchObject([
      { name: 'A', cents: 100, optional: false },
    ]);
    expect(choicesHtml(quotePageOf(ctx, plain), [])).not.toContain('Update total');
  });

  it('works the total out itself and stores what was accepted', async () => {
    const { ctx, q, token, lights, gold, design, silver } = await sent();
    const answer = (picks: string[], totalCents?: number) =>
      answerQuote(ctx, token, {
        decision: 'accepted',
        name: 'Ann',
        picks,
        ...(totalCents === undefined ? {} : { totalCents }),
      });
    expect(() => answer([gold], 1)).toThrow();
    expect(() => answer([lights])).toThrow('Choose one of "Package"');
    expect(() => answer([gold, silver])).toThrow('Choose one of "Package"');
    expect(() => answer([gold, design])).toThrow('not a choice');
    expect(getQuote(ctx, q.id).status).toBe('sent');
    const done = answer([gold, lights], 48000);
    expect(done).toMatchObject({ status: 'accepted', totalCents: 48000 });
    expect(done.lines.map((l) => l.picked)).toEqual([undefined, true, false, true]);
    const inv = invoiceFromQuote(ctx, q.id);
    expect(inv.totalCents).toBe(48000);
    expect(inv.lines.map((l) => l.name)).toEqual(['Design', 'Lights', 'Gold']);
  });

  it('takes the starting choices when an old link says nothing about them', async () => {
    const { ctx, q, token } = await sent();
    answerQuote(ctx, token, { decision: 'accepted', name: 'Ann' });
    expect(getQuote(ctx, q.id).totalCents).toBe(q.totalCents);
    expect(getInvoice(ctx, invoiceFromQuote(ctx, q.id).id).lines).toHaveLength(2);
  });

  it('refuses choices that make no sense', () => {
    const ctx = makeCtx();
    const make = (lines: QuoteInput['lines']) => () => createQuote(ctx, { title: 'T', lines });
    const one = { quantity: 1, unitPrice: 5 };
    expect(make([{ name: 'A', ...one, choice: 'P' }])).toThrow('at least two packages');
    const two = { ...one, choice: 'P', picked: true };
    expect(
      make([
        { name: 'A', ...two },
        { name: 'B', ...two },
      ]),
    ).toThrow('Only one package');
    expect(make([{ name: 'A', ...one, optional: true }])).toThrow('at least one line');
    const many = Array.from({ length: 41 }, (_, i) => ({
      name: String(i),
      ...one,
      optional: true,
    }));
    expect(make([{ name: 'A', ...one }, ...many])).toThrow('at most 40');
    const q = createQuote(ctx, picky);
    const changed = updateQuote(ctx, q.id, { lines: [{ name: 'Only', ...one }] });
    expect(changed.totalCents).toBe(500);
  });

  it('tells the seller once when the customer opens it', async () => {
    const { ctx, c, q, token } = await sent();
    expect(getQuote(ctx, q.id).openedAt).toBeNull();
    const first = recordQuoteOpened(ctx, token).openedAt;
    expect(first).toBe(ctx.now().toISOString());
    ctx.advance(60_000);
    expect(recordQuoteOpened(ctx, token).openedAt).toBe(first);
    const events = ctx.db
      .prepare("SELECT count(*) AS n FROM events WHERE type = 'quote.opened' AND contact_id = ?")
      .get(c.id);
    expect(events).toEqual({ n: 1 });
    const user = ensureOwnerCtx(ctx);
    expect(JSON.stringify(listNotifications(ctx, user.id))).toContain('opened quote Q-1001');
    expect(() => recordQuoteOpened(ctx, 'bad')).toThrow('not valid');
    const draft = createQuote(ctx, { ...picky, contactId: c.id });
    const t = quoteLink(ctx, draft)?.split('/q/')[1] ?? '';
    expect(recordQuoteOpened(ctx, t).openedAt).toBeNull();
    expect(formatMoney(5, 'GBP')).toBe('£0.05');
    saveSettings(ctx, { publicBaseUrl: null });
  });
});

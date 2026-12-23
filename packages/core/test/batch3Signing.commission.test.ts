import { describe, expect, it } from 'vitest';
import {
  commissionCsv,
  commissionReport,
  commissionViewers,
  createContact,
  createDeal,
  createInvoice,
  createPipeline,
  createProduct,
  createQuote,
  createUser,
  decideQuote,
  deleteCommissionRule,
  issueInvoice,
  listCommissionRules,
  moveDeal,
  recordPayment,
  saveCommissionRule,
  saveDealSplit,
  sendQuote,
  setCommissionViewers,
  setExchangeRate,
  type CommissionRuleInput,
  type InvoiceInput,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx(); // It is 3 December 2026.
  const owner = ensureOwnerCtx(ctx);
  const seller = (name: string) =>
    createUser(ctx, {
      name,
      email: `${name.toLowerCase()}@bloom.example`,
      password: 'correct horse battery',
      role: 'staff',
    });
  const ann = seller('Ann');
  const bob = seller('Bob');
  const pipeline = createPipeline(ctx, {
    name: 'Sales',
    stages: [{ name: 'New' }, { name: 'Won', outcome: 'won' }, { name: 'Lost', outcome: 'lost' }],
  });
  const buyer = createContact(ctx, { email: 'buyer@mail.example', ownerId: ann.id });
  const win = (amount: number, more: { ownerId?: string; currency?: string } = {}) => {
    const d = createDeal(ctx, {
      name: `Deal ${String(amount)}`,
      amount,
      pipelineId: pipeline.id,
      contactId: buyer.id,
      ownerId: ann.id,
      ...more,
    });
    return moveDeal(ctx, d.id, pipeline.stages[1]?.id ?? '');
  };
  const rule = (r: Partial<CommissionRuleInput> & Pick<CommissionRuleInput, 'basis'>) =>
    saveCommissionRule(ctx, { name: 'Rule', startsOn: '2026-01-01', ...r });
  const report = (from = '2026-12', to = from, userId?: string) =>
    commissionReport(ctx, { from, to }, userId);
  const bill = (lines: InvoiceInput['lines'], dealId?: string) =>
    issueInvoice(
      ctx,
      createInvoice(ctx, { contactId: buyer.id, lines, ...(dealId ? { dealId } : {}) }).id,
    );
  return { ctx, owner, ann, bob, buyer, win, rule, report, bill, pipeline };
}

/** A refund as Stripe left it, without asking Stripe. */
function refund(ctx: TestCtx, invoiceId: string, cents: number): void {
  const at = ctx.now().toISOString();
  ctx.db
    .prepare(
      `INSERT INTO refunds (id, payment_id, amount_cents, status, created_at, finished_at)
       SELECT ?, id, ?, 'done', ?, ? FROM payments WHERE invoice_id = ? ORDER BY paid_at LIMIT 1`,
    )
    .run(ctx.newId(), cents, at, at, invoiceId);
}

describe('commission on won deals', () => {
  it('pays the owner, shares a split deal, and lists what it came from', () => {
    const s = setup();
    s.rule({ basis: 'won_deals', percent: 10, roleId: 'staff' });
    s.win(1000);
    const shared = s.win(333.33);
    saveDealSplit(s.ctx, shared.id, [
      { userId: s.ann.id, percent: 50 },
      { userId: s.bob.id, percent: 50 },
    ]);
    s.win(500, { ownerId: s.owner.id }); // The rule is for staff only.
    const r = s.report();
    expect(r.people.map((p) => [p.name, p.totalCents])).toEqual([
      ['Ann', 11_667],
      ['Bob', 1667],
    ]);
    expect(r.lines).toHaveLength(3);
    expect(r.lines.find((l) => l.baseCents === 100_000)).toMatchObject({
      label: 'Deal 1000',
      kind: 'won',
      cents: 10_000,
      day: '2026-12-03',
    });
    // One person's own report, also when it is empty.
    expect(s.report('2026-12', '2026-12', s.bob.id).people).toHaveLength(1);
    expect(s.report('2026-11', '2026-11', s.bob.id).people).toEqual([
      { userId: s.bob.id, name: 'Bob', byMonth: [0], totalCents: 0 },
    ]);
  });

  it('counts the lines of an accepted quote before tax, by product', async () => {
    const s = setup();
    const lights = createProduct(s.ctx, { name: 'Lights', unitPrice: 100 });
    s.rule({ basis: 'won_deals', percent: 10, name: 'All' });
    s.rule({ basis: 'won_deals', percent: 50, name: 'Lights', productId: lights.id });
    const d = createDeal(s.ctx, {
      name: 'Garden',
      pipelineId: s.pipeline.id,
      contactId: s.buyer.id,
      ownerId: s.ann.id,
    });
    const q = createQuote(s.ctx, {
      title: 'Garden',
      dealId: d.id,
      lines: [
        { productId: lights.id, quantity: 1, taxPercent: 20 },
        { name: 'Work', quantity: 1, unitPrice: 300, taxPercent: 20 },
      ],
    });
    await sendQuote(s.ctx, { send: () => Promise.resolve({ providerMessageId: 'x' }) }, q.id);
    decideQuote(s.ctx, q.id, { decision: 'accepted', by: 'Buyer' });
    moveDeal(s.ctx, d.id, s.pipeline.stages[1]?.id ?? '');
    const r = s.report();
    expect(r.lines.map((l) => [l.rule, l.baseCents, l.cents]).sort()).toEqual([
      ['All', 30_000, 3000],
      ['Lights', 10_000, 5000],
    ]);
    expect(r.lines[0]?.label).toBe('Garden (Q-1001)');
  });

  it('uses the closest rule that is running on the day', () => {
    const s = setup();
    s.rule({ basis: 'won_deals', percent: 1, name: 'Everyone' });
    s.rule({ basis: 'won_deals', percent: 2, name: 'Staff', roleId: 'staff' });
    s.rule({ basis: 'won_deals', percent: 3, name: 'Old', userId: s.ann.id, endsOn: '2026-11-30' });
    s.rule({
      basis: 'won_deals',
      percent: 9,
      name: 'Later',
      userId: s.ann.id,
      startsOn: '2027-01-01',
    });
    s.win(100);
    expect(s.report().lines.map((l) => l.rule)).toEqual(['Staff']);
    s.rule({
      basis: 'won_deals',
      percent: 4,
      name: 'Ann',
      userId: s.ann.id,
      startsOn: '2026-12-01',
    });
    expect(s.report().lines.map((l) => [l.rule, l.cents])).toEqual([['Ann', 400]]);
  });

  it('pays higher bands within a month, and a refund takes back the top of them', () => {
    const s = setup();
    s.rule({
      basis: 'won_deals',
      percent: 5,
      tiers: [{ from: 1000, percent: 10 }],
    });
    const first = s.win(1000);
    const second = s.win(1000);
    expect(s.report().people[0]?.totalCents).toBe(5000 + 10_000);
    const inv = s.bill([{ name: 'Work', quantity: 1, unitPrice: 1000 }], second.id);
    recordPayment(s.ctx, inv.id, { method: 'cash', amount: 1000 });
    s.ctx.advance(40 * DAY);
    refund(s.ctx, inv.id, 150_000); // More than the deal: never takes back more than it gave.
    const r = s.report('2026-12', '2027-01');
    expect(r.months).toEqual(['2026-12', '2027-01']);
    expect(r.people[0]?.byMonth).toEqual([15_000, -10_000]);
    expect(r.lines[0]).toMatchObject({ kind: 'refund', month: '2027-01', dealId: second.id });
    expect(first.id).not.toBe(second.id);
  });

  it('converts at the rate of the day, and says what it had to leave out', () => {
    const s = setup();
    s.rule({ basis: 'won_deals', percent: 10 });
    s.win(100, { currency: 'EUR' });
    expect(s.report()).toMatchObject({ unconverted: 1, people: [], currency: 'GBP' });
    setExchangeRate(s.ctx, { currency: 'EUR', rate: 1.25, day: '2026-12-01' });
    expect(s.report()).toMatchObject({ unconverted: 0, people: [{ totalCents: 800 }] });
  });
});

describe('commission on paid invoices', () => {
  it('follows the money: part payments, then a refund in its own month', () => {
    const s = setup();
    s.rule({ basis: 'paid_invoices', percent: 10 });
    const inv = s.bill([{ name: 'Work', quantity: 1, unitPrice: 100, taxPercent: 20 }]);
    expect(s.report().lines).toEqual([]);
    recordPayment(s.ctx, inv.id, { method: 'cash', amount: 40 });
    recordPayment(s.ctx, inv.id, { method: 'cash', amount: 80 });
    // Before tax it is 100.00, and it is Ann's: she looks after the customer.
    expect(s.report().people).toMatchObject([{ name: 'Ann', totalCents: 1000 }]);
    expect(s.report().lines.map((l) => l.baseCents)).toEqual([6667, 3333]);
    s.ctx.advance(31 * DAY);
    refund(s.ctx, inv.id, 4000);
    const r = s.report('2026-12', '2027-01');
    expect(r.people[0]?.byMonth).toEqual([1000, -333]);
    const csv = commissionCsv(r);
    expect(csv.split('\r\n')[0]).toBe(
      'Person,Date,What,From,Rule,Amount before tax (GBP),Commission (GBP)',
    );
    expect(csv).toContain('Ann,2027-01-03,Refund,Invoice INV-1001,Rule,-33.33,-3.33');
  });

  it('earns a fixed amount as the invoice is paid, once for each invoice', () => {
    const s = setup();
    s.rule({ basis: 'paid_invoices', fixed: 25 });
    const inv = s.bill([
      { name: 'One', quantity: 1, unitPrice: 50 },
      { name: 'Two', quantity: 1, unitPrice: 50 },
    ]);
    recordPayment(s.ctx, inv.id, { method: 'cash', amount: 50 });
    expect(s.report().people[0]?.totalCents).toBe(1250);
    recordPayment(s.ctx, inv.id, { method: 'cash', amount: 50 });
    expect(s.report().people[0]?.totalCents).toBe(2500);
  });
});

describe('the rules themselves', () => {
  it('are checked, changed and deleted', () => {
    const s = setup();
    const r = s.rule({ basis: 'won_deals', percent: 12.5, tiers: [{ from: 900, percent: 15 }] });
    expect(r).toMatchObject({ who: 'Everyone', rateBp: 1250, tiers: [{ fromCents: 90_000 }] });
    const changed = saveCommissionRule(
      s.ctx,
      { name: 'Two', basis: 'won_deals', fixed: 5, userId: s.ann.id, startsOn: '2026-01-01' },
      r.id,
    );
    expect(changed).toMatchObject({ who: 'Ann', fixedCents: 500, rateBp: null, tiers: [] });
    expect(s.rule({ basis: 'won_deals', percent: 1, roleId: 'staff' }).who).toMatch(/staff/i);
    const bad: Partial<CommissionRuleInput>[] = [
      {},
      { percent: 5, fixed: 5 },
      { percent: 101 },
      { percent: 5, userId: s.ann.id, roleId: 'staff' },
      { fixed: 5, tiers: [{ from: 1, percent: 1 }] },
      { percent: 5, endsOn: '2025-01-01' },
      { percent: 5, userId: 'nobody' },
      { percent: 5, roleId: 'nobody' },
      { percent: 5, productId: 'nothing' },
      {
        percent: 5,
        tiers: [
          { from: 1, percent: 1 },
          { from: 1, percent: 2 },
        ],
      },
    ];
    for (const b of bad) expect(() => s.rule({ basis: 'won_deals', ...b })).toThrow();
    expect(() =>
      saveCommissionRule(
        s.ctx,
        { name: 'x', basis: 'won_deals', percent: 1, startsOn: '2026-01-01' },
        'gone',
      ),
    ).toThrow('was not found');
    deleteCommissionRule(s.ctx, r.id);
    expect(() => {
      deleteCommissionRule(s.ctx, r.id);
    }).toThrow('was not found');
    expect(listCommissionRules(s.ctx)).toHaveLength(1);
    expect(() => s.report('2026-12', '2026-11')).toThrow('comes after');
    expect(() => s.report('2020-01', '2026-11')).toThrow('36 months');
    expect(commissionViewers(s.ctx)).toEqual([]);
    expect(setCommissionViewers(s.ctx, [s.bob.id, s.bob.id])).toEqual([s.bob.id]);
    expect(commissionViewers(s.ctx)).toEqual([s.bob.id]);
  });
});

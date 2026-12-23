import { describe, expect, it } from 'vitest';
import {
  businessPeriod,
  createCompany,
  createContact,
  createContract,
  createCreditNote,
  createDeal,
  createInvoice,
  createProduct,
  customerStatement,
  deleteInvoice,
  ensureDefaultPipeline,
  eraseContact,
  exportContactData,
  getDeal,
  getInvoice,
  getLateFeeRule,
  getRenewal,
  issueInvoice,
  chargeLateFees,
  listInvoices,
  listLateFees,
  listRenewals,
  makeRenewalDeals,
  makeRenewalNow,
  moveDeal,
  productProfit,
  recordPayment,
  saveLateFeeRule,
  saveRenewal,
  sendStatement,
  statementPdf,
  taxReport,
  taxReportCsv,
  updateContact,
  updateContract,
  updateInvoice,
  type EmailFile,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
const invoice = (ctx: TestCtx, input: Parameters<typeof createInvoice>[1]) =>
  issueInvoice(ctx, createInvoice(ctx, input).id);

describe('tax report', () => {
  it('adds tax by rate and currency, with credit notes taken off', () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const inv = invoice(ctx, {
      lines: [
        { name: 'Chair', quantity: 2, unitPrice: 50, taxPercent: 20 },
        { name: 'Book', quantity: 1, unitPrice: 100, taxPercent: 5 },
      ],
    });
    invoice(ctx, {
      currency: 'EUR',
      lines: [{ name: 'Lamp', quantity: 1, unitPrice: 10, taxPercent: 21 }],
    });
    createInvoice(ctx, { lines: [{ name: 'Draft', quantity: 1, unitPrice: 9, taxPercent: 20 }] });
    createCreditNote(ctx, inv.id, { lines: [{ lineId: inv.lines[0]?.id ?? '', quantity: 1 }] });
    // An amount only: shared over the rates, and nothing gets lost.
    const part = createCreditNote(ctx, inv.id, { amount: 10.01 });
    const r = taxReport(ctx);
    expect(r).toMatchObject({ from: '2026-10-01', to: '2026-12-03' });
    expect(r.rows.map((x) => [x.currency, x.taxRateBp, x.salesCents, x.taxCents])).toEqual([
      ['EUR', 2100, 1000, 210],
      ['GBP', 2000, 10000, 2000],
      ['GBP', 500, 10000, 500],
    ]);
    const gbp = r.totals.find((t) => t.currency === 'GBP');
    expect(gbp).toMatchObject({ salesCents: 20000, taxCents: 2500 });
    expect((gbp?.creditedCents ?? 0) + (gbp?.creditedTaxCents ?? 0)).toBe(6000 + part.totalCents);
    expect(taxReport(ctx, { period: 'last_year' }).rows).toEqual([]);
    const csv = taxReportCsv(ctx, { from: '2026-12-01', to: '2026-12-31' });
    expect(csv.name).toMatch(/2026-12-01.*\.csv$/);
    expect(csv.text).toContain('Tax charged');
    expect(csv.text).toContain('20.00');
    expect(businessPeriod(ctx, { period: 'last_month' })).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(() => taxReport(ctx, { from: '2026-12-31', to: '2026-12-01' })).toThrow('from');
  });
});

describe('profit for each product', () => {
  it('uses the cost on the day of the invoice, and says when it is not known', () => {
    const ctx = makeCtx();
    const p = createProduct(ctx, { name: 'Vase', unitPrice: 20, cost: 12, currency: 'GBP' });
    const q = createProduct(ctx, { name: 'Card', unitPrice: 2, currency: 'GBP' });
    const inv = invoice(ctx, {
      currency: 'GBP',
      lines: [
        { productId: p.id, quantity: 4 },
        { productId: q.id, quantity: 1 },
        { name: 'Work', quantity: 1, unitPrice: 18 },
      ],
    });
    ctx.db.prepare('UPDATE products SET cost_cents = 9999 WHERE id = ?').run(p.id);
    const line = inv.lines[0]?.id ?? '';
    createCreditNote(ctx, inv.id, { lines: [{ lineId: line, quantity: 1 }] });
    createCreditNote(ctx, inv.id, { amount: 8 });
    const r = productProfit(ctx, { period: 'this_month' });
    const vase = r.rows.find((x) => x.name === 'Vase');
    // 80 less one returned (20) less its share of 8 over 100 (6.40).
    expect(vase).toMatchObject({
      quantity: 3,
      salesCents: 5360,
      costCents: 3600,
      profitCents: 1760,
    });
    expect(r.rows.find((x) => x.name === 'Card')).toMatchObject({
      costCents: null,
      profitCents: null,
      marginPercent: null,
    });
    expect(r.totals).toEqual([
      { currency: 'GBP', salesCents: 5360, costCents: 3600, profitCents: 1760 },
    ]);
  });
});

describe('customer statement', () => {
  it('starts with what was owed, then lists everything with a running balance', async () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const shop = createCompany(ctx, { name: 'Corner Shop' });
    const ann = createContact(ctx, {
      email: 'ann@shop.example',
      firstName: 'Ann',
      companyId: shop.id,
    });
    const old = invoice(ctx, {
      contactId: ann.id,
      dueDays: 10,
      lines: [{ name: 'A', quantity: 1, unitPrice: 100 }],
    });
    ctx.advance(40 * DAY); // 12 January 2027
    recordPayment(ctx, old.id, { amount: 30, method: 'cash' });
    const inv = invoice(ctx, {
      contactId: ann.id,
      lines: [{ name: 'B', quantity: 1, unitPrice: 50 }],
    });
    createCreditNote(ctx, inv.id, { amount: 5 });
    const of = { contactId: ann.id };
    const s = customerStatement(ctx, of, { period: 'this_year' });
    expect(s).toMatchObject({ customer: 'Ann', from: '2027-01-01', to: '2027-01-12' });
    expect(s.sections).toHaveLength(1);
    expect(s.sections[0]).toMatchObject({
      currency: 'GBP',
      openingCents: 10000,
      closingCents: 11500,
      overdueCents: 7000,
    });
    expect(s.sections[0]?.rows.map((r) => [r.what, r.cents, r.balanceCents])).toEqual([
      ['Invoice INV-1002', 5000, 15000],
      ['Credit note CN-1001 for INV-1002', -500, 14500],
      ['Payment for INV-1001 (cash)', -3000, 11500],
    ]);
    expect(customerStatement(ctx, { companyId: shop.id }, { period: 'this_year' }).customer).toBe(
      'Corner Shop',
    );
    expect(customerStatement(ctx, { companyId: shop.id }).sections[0]?.closingCents).toBe(11500);
    expect(customerStatement(ctx, of, { to: '2020-01-01' }).sections).toEqual([]);

    const pdf = statementPdf(ctx, of, { period: 'this_year' });
    expect(pdf.name).toBe('Statement 2027-01-01 to 2027-01-12.pdf');
    expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(statementPdf(ctx, of, { to: '2020-01-01' }).bytes.length).toBeGreaterThan(300);

    const mails: { text: string; attachments?: EmailFile[] }[] = [];
    const transport = {
      send: (e: { text: string; attachments?: EmailFile[] }) => {
        mails.push(e);
        return Promise.resolve({ providerMessageId: 'p' });
      },
    };
    const m = await sendStatement(ctx, transport, { companyId: shop.id }, { contactId: ann.id });
    expect(mails[0]?.text).toContain('Still to pay: £115.00');
    expect(mails[0]?.attachments?.[0]?.filename).toMatch(/^Statement .*\.pdf$/);
    expect(ctx.db.prepare('SELECT attachments FROM messages WHERE id = ?').get(m.id)).toEqual({
      attachments: JSON.stringify([mails[0]?.attachments?.[0]?.filename]),
    });
    await sendStatement(ctx, transport, of, { contactId: ann.id, period: { to: '2020-01-01' } });
    expect(mails[1]?.text).toContain('Nothing is owed.');
    const bob = createContact(ctx, { email: 'bob@other.example' });
    await expect(sendStatement(ctx, transport, of, { contactId: bob.id })).rejects.toThrow(
      'only goes to the customer',
    );
    expect(customerStatement(ctx, { contactId: bob.id }).customer).toBe('bob@other.example');
  });

  it('runs over several pages, and says when the business owes the customer', () => {
    const ctx = makeCtx();
    ensureOwnerCtx(ctx);
    const ann = createContact(ctx, { email: 'ann@x.example' });
    for (let i = 0; i < 45; i += 1) {
      const inv = invoice(ctx, {
        contactId: ann.id,
        lines: [{ name: 'A', quantity: 1, unitPrice: 1 }],
      });
      recordPayment(ctx, inv.id, { amount: 1, method: 'cash' });
      if (i === 0) createCreditNote(ctx, inv.id, {});
    }
    const s = customerStatement(ctx, { contactId: ann.id });
    expect(s.sections[0]?.closingCents).toBe(-100);
    expect(
      statementPdf(ctx, { contactId: ann.id })
        .bytes.toString('latin1')
        .match(/\/Type \/Page\b/g)?.length,
    ).toBeGreaterThan(1);
  });
});

describe('late fees', () => {
  const rule = { on: true, kind: 'percent' as const, percent: 2, graceDays: 5, everyDays: 30 };
  const late = (ctx: TestCtx) => {
    const ann = createContact(ctx, { email: 'ann@x.example' });
    return invoice(ctx, {
      contactId: ann.id,
      dueDays: 10,
      lines: [{ name: 'A', quantity: 1, unitPrice: 100 }],
    });
  };

  it('is off by default, and adds one fee for each overdue period', () => {
    const ctx = makeCtx();
    const inv = late(ctx);
    ctx.advance(60 * DAY);
    expect(getLateFeeRule(ctx).on).toBe(false);
    expect(chargeLateFees(ctx)).toBe(0);
    // Turned on now: what was late before that is not charged for the past.
    saveLateFeeRule(ctx, rule);
    chargeLateFees(ctx);
    const past = listLateFees(ctx, inv.id).length;
    expect(past).toBeLessThanOrEqual(1);
    ctx.advance(31 * DAY);
    expect(chargeLateFees(ctx)).toBe(1);
    expect(chargeLateFees(ctx)).toBe(0);
    const fees = listLateFees(ctx, inv.id);
    expect(fees).toHaveLength(past + 1);
    const draft = getInvoice(ctx, fees[0]?.charge?.id ?? '');
    expect(draft).toMatchObject({ status: 'draft', contactId: inv.contactId });
    expect(draft.lines[0]).toMatchObject({ name: 'Late fee for INV-1001', unitPriceCents: 200 });
    expect(listInvoices(ctx, { status: 'draft' })).toHaveLength(1);
  });

  it('puts the next fee on the same draft, and a removed fee stays gone', () => {
    const ctx = makeCtx();
    saveLateFeeRule(ctx, { ...rule, kind: 'fixed', amount: 15 });
    const inv = late(ctx);
    ctx.advance(16 * DAY);
    expect(chargeLateFees(ctx)).toBe(1);
    ctx.advance(30 * DAY);
    expect(chargeLateFees(ctx)).toBe(1);
    const id = listLateFees(ctx, inv.id)[1]?.charge?.id ?? '';
    expect(getInvoice(ctx, id).totalCents).toBe(3000);
    updateInvoice(ctx, id, { lines: [{ name: 'Late fee', quantity: 1, unitPrice: 15 }] });
    expect(chargeLateFees(ctx)).toBe(0);
    deleteInvoice(ctx, id);
    expect(chargeLateFees(ctx)).toBe(0);
    expect(listLateFees(ctx, inv.id).map((f) => f.charge)).toEqual([null, null]);
  });

  it('checks the rule, and remembers when it was turned on', () => {
    const ctx = makeCtx();
    expect(() => saveLateFeeRule(ctx, { ...rule, percent: 0 })).toThrow('how much');
    expect(() => saveLateFeeRule(ctx, { ...rule, everyDays: 1 })).toThrow('at least 7');
    const since = saveLateFeeRule(ctx, rule).since;
    ctx.advance(5 * DAY);
    expect(saveLateFeeRule(ctx, { ...rule, percent: 3 }).since).toBe(since);
    expect(saveLateFeeRule(ctx, { ...rule, on: false }).since).toBeNull();
  });
});

describe('repeat and renewal deals', () => {
  function won() {
    const ctx = makeCtx();
    const { stages } = ensureDefaultPipeline(ctx);
    const ann = createContact(ctx, { email: 'ann@x.example', firstName: 'Ann' });
    const deal = createDeal(ctx, { name: 'Yearly care', amount: 500, contactId: ann.id });
    const stage = (outcome: string) => stages.find((s) => s.outcome === outcome)?.id ?? '';
    return { ctx, deal, ann, win: (id: string) => moveDeal(ctx, id, stage('won')), stage };
  }

  it('makes the next deal once, months after it is won, and repeats', () => {
    const { ctx, deal, win } = won();
    const of = { dealId: deal.id };
    expect(getRenewal(ctx, of)).toBeNull();
    expect(saveRenewal(ctx, of, { months: 12 })).toMatchObject({ status: 'waiting', makeOn: null });
    win(deal.id);
    expect(getRenewal(ctx, of)).toMatchObject({ status: 'planned', makeOn: '2027-12-03' });
    expect(makeRenewalDeals(ctx)).toBe(0);
    ctx.advance(365 * DAY);
    expect(makeRenewalDeals(ctx)).toBe(1);
    expect(makeRenewalDeals(ctx)).toBe(0);
    const made = getRenewal(ctx, of);
    expect(made?.status).toBe('made');
    expect(getDeal(ctx, made?.madeDeal?.id ?? '')).toMatchObject({
      name: 'Yearly care',
      amountCents: 50000,
      contactId: deal.contactId,
    });
    expect(getRenewal(ctx, { dealId: made?.madeDeal?.id ?? '' })).toMatchObject({
      months: 12,
      status: 'waiting',
    });
    expect(() => saveRenewal(ctx, of, { months: 1 })).toThrow('already made');
    expect(listRenewals(ctx).map((r) => r.status)).toEqual(['waiting', 'made']);
  });

  it('can make it on a chosen day or now, and stops when the deal is lost', () => {
    const { ctx, deal, win, stage } = won();
    const of = { dealId: deal.id };
    expect(() => saveRenewal(ctx, of, { onDate: '2026-01-01' })).toThrow('not in the past');
    const r = saveRenewal(ctx, of, { onDate: '2027-01-10' });
    expect(makeRenewalNow(ctx, r?.id ?? '').status).toBe('waiting');
    win(deal.id);
    expect(makeRenewalNow(ctx, r?.id ?? '')).toMatchObject({ status: 'made' });
    expect(makeRenewalNow(ctx, r?.id ?? '').madeDeal).not.toBeNull();
    expect(() => makeRenewalNow(ctx, 'nope')).toThrow('not found');
    const other = createDeal(ctx, { name: 'Other' });
    saveRenewal(ctx, { dealId: other.id }, { months: 1 });
    moveDeal(ctx, other.id, stage('lost'), 'Price');
    expect(getRenewal(ctx, { dealId: other.id })?.status).toBe('stopped');
    expect(saveRenewal(ctx, { dealId: other.id }, null)).toBeNull();
    expect(getRenewal(ctx, { dealId: other.id })).toBeNull();
  });

  it('makes a deal before a contract ends, and again when it is extended', () => {
    const { ctx, ann } = won();
    const k = createContract(ctx, {
      name: 'Gold care',
      contactId: ann.id,
      unit: 'hours',
      included: 5,
      endsOn: '2027-01-31',
    });
    const of = { contractId: k.id };
    saveRenewal(ctx, of, { daysBefore: 30 });
    expect(getRenewal(ctx, of)).toMatchObject({ makeOn: '2027-01-01', customer: 'Ann' });
    ctx.advance(30 * DAY);
    expect(makeRenewalDeals(ctx)).toBe(1);
    expect(getRenewal(ctx, of)?.madeDeal?.name).toBe('Renew Gold care');
    expect(makeRenewalDeals(ctx)).toBe(0);
    updateContract(ctx, k.id, { endsOn: '2028-01-31' });
    expect(getRenewal(ctx, of)).toMatchObject({ status: 'planned', makeOn: '2028-01-01' });
  });

  it('one that cannot be made does not hold up the others', () => {
    const { ctx, deal, win, ann } = won();
    const b = createDeal(ctx, { name: 'Second', contactId: ann.id });
    for (const d of [deal, b]) {
      saveRenewal(ctx, { dealId: d.id }, { onDate: '2026-12-03' });
      win(d.id);
    }
    ctx.db.exec(
      `CREATE TRIGGER no_second BEFORE INSERT ON deals WHEN NEW.name = 'Second'
       BEGIN SELECT RAISE(ABORT, 'a field is missing'); END`,
    );
    expect(() => makeRenewalDeals(ctx)).toThrow('Second: a field is missing');
    expect(getRenewal(ctx, { dealId: deal.id })?.status).toBe('made');
  });
});

it('a person’s export and erasure cover the new money records', () => {
  const ctx = makeCtx();
  ensureOwnerCtx(ctx);
  const ann = createContact(ctx, { email: 'ann@x.example' });
  updateContact(ctx, ann.id, { firstName: 'Ann' });
  saveLateFeeRule(ctx, { on: true, kind: 'fixed', amount: 5 });
  const inv = invoice(ctx, {
    contactId: ann.id,
    dueDays: 0,
    lines: [{ name: 'A', quantity: 1, unitPrice: 10 }],
  });
  ctx.advance(3 * DAY);
  chargeLateFees(ctx);
  recordPayment(ctx, inv.id, { amount: 10, method: 'cash' });
  const payment = ctx.db.prepare('SELECT id FROM payments').get() as { id: string };
  ctx.db
    .prepare(
      `INSERT INTO refunds (id, payment_id, amount_cents, status, reason, by_name, created_at)
       VALUES ('r', ?, 100, 'failed', 'Ann was ill', 'Sam', '2026-12-06T00:00:00.000Z')`,
    )
    .run(payment.id);
  const data = exportContactData(ctx, ann.id) as unknown as Record<string, unknown[]>;
  expect(data.lateFees).toHaveLength(1);
  expect(data.refunds).toHaveLength(1);
  expect(data.paymentStages).toEqual([]);
  eraseContact(ctx, ann.id, 'ann@x.example');
  expect(ctx.db.prepare('SELECT reason FROM refunds').get()).toEqual({ reason: null });
});

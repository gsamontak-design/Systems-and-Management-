import { describe, expect, it } from 'vitest';
import {
  contactTimeline,
  createContact,
  createCreditNote,
  createInvoice,
  creditNoteLabel,
  exportContactData,
  getCreditNote,
  getInvoice,
  issueInvoice,
  listCreditNotes,
  overview,
  receivables,
  recordPayment,
  runReport,
  saveStripeAccount,
  retirePaymentLink,
  setPaymentLink,
  voidInvoice,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const c = createContact(ctx, { email: 'ann@x.example' });
  const draft = createInvoice(ctx, {
    contactId: c.id,
    lines: [
      { name: 'Wreath', quantity: 3, unitPrice: 33.33, discountPercent: 10, taxPercent: 20 },
      { name: 'Card', quantity: 1, unitPrice: 5 },
    ],
  });
  return { ctx, c, draft, inv: issueInvoice(ctx, draft.id) };
}

describe('credit notes', () => {
  it('credits an unpaid invoice in full and leaves the invoice itself alone', () => {
    const { ctx, c, inv } = setup();
    setPaymentLink(ctx, inv.id, { id: 'pl_1', url: 'https://pay.example' });
    const note = createCreditNote(ctx, inv.id, { reason: 'Broken' });
    expect(note).toMatchObject({
      number: 1001,
      invoice: 'INV-1001',
      reason: 'Broken',
      totalCents: inv.totalCents,
      taxCents: inv.taxCents,
      discountCents: inv.discountCents,
      refundCents: 0,
    });
    expect(creditNoteLabel(note)).toBe('CN-1001');
    const after = getInvoice(ctx, inv.id);
    expect(after).toMatchObject({ status: 'paid', balanceCents: 0, paidCents: 0 });
    expect(after.paymentLinkUrl).toBeNull();
    expect([after.lines, after.totalCents]).toEqual([inv.lines, inv.totalCents]);
    expect(receivables(ctx)).toEqual([]);
    expect(contactTimeline(ctx, c.id).items[0]).toMatchObject({ type: 'invoice.credited' });
    expect(() => createCreditNote(ctx, inv.id)).toThrow('credited in full');
    expect(exportContactData(ctx, c.id).creditNotes).toHaveLength(1);
  });

  it('adds up to exactly the invoice however it is split', () => {
    const { ctx, inv } = setup();
    const [wreath] = inv.lines;
    createCreditNote(ctx, inv.id, { lines: [{ lineId: wreath?.id ?? '', quantity: 1 }] });
    expect(() =>
      createCreditNote(ctx, inv.id, { lines: [{ lineId: wreath?.id ?? '', quantity: 2.5 }] }),
    ).toThrow('Only 2 of "Wreath"');
    createCreditNote(ctx, inv.id, { amount: 10.01 });
    const rest = createCreditNote(ctx, inv.id);
    expect(rest.lines).toMatchObject([{ name: 'Credit on invoice INV-1001', taxRateBp: 0 }]);
    const all = listCreditNotes(ctx, { invoiceId: inv.id });
    expect(all).toHaveLength(3);
    expect(all.reduce((n, x) => n + x.totalCents, 0)).toBe(inv.totalCents);
    expect(all.reduce((n, x) => n + x.taxCents, 0)).toBe(inv.taxCents);
  });

  it('says how much is due back when it was already paid, and moves no money', () => {
    const { ctx, inv } = setup();
    recordPayment(ctx, inv.id, { amount: 100, method: 'cash' });
    const owed = inv.totalCents - 10_000;
    const first = createCreditNote(ctx, inv.id, { amount: (owed + 500) / 100 });
    expect(first.refundCents).toBe(500);
    expect(createCreditNote(ctx, inv.id, { amount: 1 }).refundCents).toBe(100);
    expect(getInvoice(ctx, inv.id)).toMatchObject({ paidCents: 10_000, balanceCents: 0 });
  });

  it('counts in what is owed and invoiced', () => {
    const { ctx, inv } = setup();
    createCreditNote(ctx, inv.id, { amount: 20 });
    const left = inv.totalCents - 2000;
    expect(receivables(ctx)[0]?.openCents).toBe(left);
    for (const field of ['total', 'balance']) {
      const r = runReport(ctx, { object: 'invoices', measure: 'sum', field });
      expect(JSON.stringify(r)).toContain(String(left));
    }
    expect(JSON.stringify(overview(ctx))).toContain(String(left));
  });

  it('refuses what makes no sense', () => {
    const { ctx, inv } = setup();
    expect(() => createCreditNote(ctx, inv.id, { amount: 9999 })).toThrow('more than the');
    expect(() => createCreditNote(ctx, inv.id, { amount: 0 })).toThrow('more than 0');
    expect(() =>
      createCreditNote(ctx, inv.id, { amount: 1, lines: [{ lineId: 'x', quantity: 1 }] }),
    ).toThrow('lines or an amount');
    expect(() => createCreditNote(ctx, inv.id, { lines: [{ lineId: 'x', quantity: 1 }] })).toThrow(
      'not found',
    );
    createCreditNote(ctx, inv.id, { amount: inv.totalCents / 100 - 1 });
    const line = inv.lines[1]?.id ?? '';
    expect(() => createCreditNote(ctx, inv.id, { lines: [{ lineId: line, quantity: 1 }] })).toThrow(
      'more than the $1.00 left',
    );
    expect(() => voidInvoice(ctx, inv.id)).toThrow('has credit notes');
    expect(() => getCreditNote(ctx, 'nope')).toThrow('not found');
    const lines = [
      { name: 'A', quantity: 1, unitPrice: 1 },
      { name: 'Free', quantity: 1, unitPrice: 0 },
    ];
    const other = createInvoice(ctx, { lines });
    expect(() => createCreditNote(ctx, other.id)).toThrow("hasn't been issued");
    issueInvoice(ctx, other.id);
    expect(() =>
      createCreditNote(ctx, other.id, {
        lines: [{ lineId: other.lines[1]?.id ?? '', quantity: 1 }],
      }),
    ).toThrow('needs an amount');
    voidInvoice(ctx, other.id);
    expect(() => createCreditNote(ctx, other.id)).toThrow('is void');
  });

  it('switches the old pay link off at Stripe', async () => {
    const { ctx, inv } = setup();
    const calls: string[] = [];
    const fake = ((url: string) => {
      calls.push(url);
      return Promise.resolve(Response.json({ id: 'acct' }));
    }) as unknown as typeof fetch;
    await retirePaymentLink(ctx, inv.id, fake);
    expect(calls).toEqual([]);
    setPaymentLink(ctx, inv.id, { id: 'pl_1', url: 'https://pay.example' });
    saveStripeAccount(ctx, { secretKey: 'rk_test_1234567890123456' });
    calls.length = 0;
    createCreditNote(ctx, inv.id, { amount: 1 });
    await retirePaymentLink(ctx, inv.id, fake);
    expect(calls).toEqual(['https://api.stripe.com/v1/payment_links/pl_1']);
  });
});

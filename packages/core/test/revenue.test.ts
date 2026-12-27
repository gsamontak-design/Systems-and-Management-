import { describe, expect, it } from 'vitest';
import { suppress } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import { addDays, businessToday, formatDate } from '../src/revenue/documents.js';
import {
  checkOverdueInvoices,
  createInvoice,
  deleteInvoice,
  findInvoiceByNumber,
  getInvoice,
  invoiceFromQuote,
  issueInvoice,
  listInvoices,
  listPayments,
  receivables,
  recordPayment,
  sendInvoice,
  updateInvoice,
  voidInvoice,
} from '../src/revenue/invoices.js';
import { formatMoney, lineTotals } from '../src/revenue/money.js';
import { createProduct, getProduct, listProducts, updateProduct } from '../src/revenue/products.js';
import {
  answerQuote,
  createQuote,
  decideQuote,
  deleteQuote,
  expireQuotes,
  findQuoteByNumber,
  getQuote,
  listQuotes,
  quoteForToken,
  quoteLink,
  quoteSummary,
  sendQuote,
  updateQuote,
} from '../src/revenue/quotes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function setup(extra: Record<string, unknown> = {}) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
    publicBaseUrl: 'https://relay.example/s/site',
    ...extra,
  });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const roses = createProduct(ctx, {
    name: 'Rose bouquet',
    sku: 'ROSE-1',
    unitPrice: 45,
    taxPercent: 20,
    description: 'A dozen red roses',
  });
  return { ctx, ann, roses };
}

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('mailbox down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

const types = (ctx: TestCtx, id: string) => contactTimeline(ctx, id).items.map((e) => e.type);

describe('money', () => {
  it('works out lines to the cent and prints amounts', () => {
    expect(lineTotals(3, 1999, 1000, 2000)).toEqual({ netCents: 5397, taxCents: 1079 });
    expect(lineTotals(1.5, 3333, 0, 0)).toEqual({ netCents: 5000, taxCents: 0 });
    expect(formatMoney(123456789, 'GBP')).toBe('£1,234,567.89');
    expect(formatMoney(-505, 'USD')).toBe('-$5.05');
    expect(formatMoney(100, 'SEK')).toBe('1.00 SEK');
  });

  it('counts dates where the business is', () => {
    const { ctx } = setup({ timezone: 'Pacific/Auckland' });
    expect(businessToday(ctx)).toBe('2026-12-03');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(formatDate('2027-01-02')).toBe('2 Jan 2027');
  });
});

describe('products', () => {
  it('keeps a price list with codes, tax and search', () => {
    const { ctx, roses } = setup();
    expect(roses).toMatchObject({
      sku: 'ROSE-1',
      unitPriceCents: 4500,
      currency: 'GBP',
      taxRateBp: 2000,
      active: true,
    });
    expect(getProduct(ctx, 'ROSE-1').id).toBe(roses.id);
    const tulips = createProduct(ctx, { name: 'Tulips', unitPrice: 12.5, currency: 'usd' });
    expect(tulips).toMatchObject({ sku: null, currency: 'USD', taxRateBp: 0 });
    expect(err(() => createProduct(ctx, { name: 'X', sku: 'ROSE-1', unitPrice: 1 })).code).toBe(
      'CONFLICT',
    );
    expect(err(() => createProduct(ctx, { name: 'X', unitPrice: 1.234 })).code).toBe('VALIDATION');
    const changed = updateProduct(ctx, tulips.id, {
      unitPrice: 14,
      taxPercent: 5,
      sku: 'TUL',
      description: 'Spring',
      active: false,
    });
    expect(changed).toMatchObject({
      unitPriceCents: 1400,
      taxRateBp: 500,
      sku: 'TUL',
      active: false,
    });
    expect(updateProduct(ctx, tulips.id, { sku: null, description: null }).sku).toBeNull();
    expect(updateProduct(ctx, tulips.id, {}).active).toBe(false);
    expect(err(() => updateProduct(ctx, tulips.id, { sku: 'ROSE-1' })).code).toBe('CONFLICT');
    expect(err(() => updateProduct(ctx, tulips.id, { active: 1 as unknown as boolean })).code).toBe(
      'VALIDATION',
    );
    expect(listProducts(ctx).map((p) => p.name)).toEqual(['Rose bouquet']);
    expect(listProducts(ctx, { includeInactive: true })).toHaveLength(2);
    expect(listProducts(ctx, { search: 'rose-' }).map((p) => p.name)).toEqual(['Rose bouquet']);
    expect(listProducts(ctx, { search: '100%' })).toEqual([]);
    expect(err(() => getProduct(ctx, 'nope')).code).toBe('NOT_FOUND');
  });
});

describe('quotes', () => {
  it('prices lines from products, with discounts and tax', () => {
    const { ctx, ann, roses } = setup();
    const q = createQuote(ctx, {
      title: 'Wedding flowers',
      contactId: ann.id,
      notes: 'Delivered on the day.',
      lines: [
        { productId: roses.id, quantity: 10, discountPercent: 10 },
        { name: 'Delivery', unitPrice: 15, quantity: 1 },
        { productId: 'ROSE-1', quantity: 1, unitPrice: 50, taxPercent: 0, name: 'Bride’s bouquet' },
      ],
    });
    expect(q).toMatchObject({
      number: 1001,
      status: 'draft',
      currency: 'GBP',
      validUntil: '2027-01-02',
      subtotalCents: 51500,
      discountCents: 4500,
      taxCents: 8100,
      totalCents: 55100,
    });
    expect(q.lines.map((l) => [l.name, l.netCents, l.taxCents, l.description])).toEqual([
      ['Rose bouquet', 40500, 8100, 'A dozen red roses'],
      ['Delivery', 1500, 0, null],
      ['Bride’s bouquet', 5000, 0, 'A dozen red roses'],
    ]);
    expect(quoteSummary(q)).toBe('Q-1001: Wedding flowers, £551.00');
    expect(
      createQuote(ctx, {
        title: 'Again',
        validDays: 0,
        lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
      }),
    ).toMatchObject({ number: 1002, validUntil: null, contactId: null });
    expect(findQuoteByNumber(ctx, 1002)?.title).toBe('Again');
    expect(findQuoteByNumber(ctx, 9)).toBeNull();
    expect(err(() => getQuote(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('refuses lines it can’t price', () => {
    const { ctx } = setup();
    const usd = createProduct(ctx, { name: 'Vase', unitPrice: 10, currency: 'USD' });
    const make = (lines: unknown[]) =>
      err(() => createQuote(ctx, { title: 'Q', lines: lines as never })).message;
    expect(make([{ productId: usd.id, quantity: 1 }])).toContain('priced in USD, not GBP');
    expect(make([{ name: 'No price', quantity: 1 }])).toContain(
      'give a product, or a name and price',
    );
    expect(make([])).toContain('Invalid quote');
    expect(make([{ name: 'x', unitPrice: 1, quantity: 0.0001 }])).toContain('3 decimal');
  });

  it('takes the contact, company and currency from a deal', () => {
    const { ctx, ann } = setup();
    const acme = createCompany(ctx, { name: 'Acme' });
    const deal = createDeal(ctx, {
      name: 'Big order',
      contactId: ann.id,
      companyId: acme.id,
      currency: 'EUR',
    });
    const q = createQuote(ctx, {
      title: 'Offer',
      dealId: deal.id,
      lines: [{ name: 'x', unitPrice: 100, quantity: 1 }],
    });
    expect(q).toMatchObject({
      dealId: deal.id,
      contactId: ann.id,
      companyId: acme.id,
      currency: 'EUR',
    });
    expect(listQuotes(ctx, { dealId: deal.id })).toHaveLength(1);
    expect(listQuotes(ctx, { contactId: ann.id, status: 'draft' })).toHaveLength(1);
    expect(
      err(() =>
        createQuote(ctx, {
          title: 'Q',
          contactId: 'nope',
          lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
        }),
      ).code,
    ).toBe('NOT_FOUND');
    expect(
      err(() =>
        createQuote(ctx, {
          title: 'Q',
          companyId: 'nope',
          lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
        }),
      ).code,
    ).toBe('NOT_FOUND');
  });

  it('changes drafts only, and deletes drafts only', () => {
    const { ctx, ann } = setup();
    const q = createQuote(ctx, { title: 'Q', lines: [{ name: 'x', unitPrice: 10, quantity: 1 }] });
    const changed = updateQuote(ctx, q.id, {
      title: 'Better',
      contactId: ann.id,
      validUntil: '2026-12-31',
      notes: 'Thanks',
    });
    expect(changed).toMatchObject({
      title: 'Better',
      contactId: ann.id,
      validUntil: '2026-12-31',
      totalCents: 1000,
    });
    expect(changed.lines).toHaveLength(1);
    const relined = updateQuote(ctx, q.id, {
      currency: 'USD',
      lines: [{ name: 'y', unitPrice: 2, quantity: 3 }],
      validUntil: null,
      notes: null,
    });
    expect(relined).toMatchObject({
      currency: 'USD',
      totalCents: 600,
      validUntil: null,
      notes: null,
    });
    expect(err(() => updateQuote(ctx, q.id, { currency: 'EUR' })).code).toBe('VALIDATION');
    expect(err(() => updateQuote(ctx, q.id, { validUntil: 'soon' })).code).toBe('VALIDATION');
    const other = createQuote(ctx, {
      title: 'Gone',
      lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
    });
    deleteQuote(ctx, other.id);
    expect(listQuotes(ctx)).toHaveLength(1);
    decideAfterSend(ctx, q.id);
    expect(err(() => updateQuote(ctx, q.id, { title: 'Late' })).code).toBe('CONFLICT');
    expect(
      err(() => {
        deleteQuote(ctx, q.id);
      }).code,
    ).toBe('CONFLICT');
  });

  it('emails the quote with an accept link, and records the answer', async () => {
    const { ctx, ann, roses } = setup();
    const deal = createDeal(ctx, { name: 'Wedding', contactId: ann.id, amount: 100 });
    const q = createQuote(ctx, {
      title: 'Wedding flowers',
      dealId: deal.id,
      currency: 'GBP',
      notes: 'Prices include delivery.',
      lines: [{ productId: roses.id, quantity: 2, discountPercent: 5 }],
    });
    const mail = mailbox();
    await sendQuote(ctx, mail, q.id);
    const email = mail.sent[0];
    expect(email?.subject).toBe('Quote Q-1001 from Bloom: Wedding flowers');
    expect(email?.text).toContain('Hi Ann,');
    expect(email?.text).toContain('- Rose bouquet: 2 x £45.00 (less 5%, + 20% tax) = £85.50');
    expect(email?.text).toContain('Discount: -£4.50');
    expect(email?.text).toContain('Total: £102.60');
    expect(email?.text).toContain('valid until 2 Jan 2027');
    expect(email?.html).toContain('<strong>Total</strong>');
    expect(email?.html).toContain('Accept or decline the quote</a>');
    const sent = getQuote(ctx, q.id);
    expect(sent.status).toBe('sent');
    // Sending again is fine (a resend), and keeps the first sent time.
    ctx.advance(60_000);
    await sendQuote(ctx, mail, q.id);
    expect(getQuote(ctx, q.id).sentAt).toBe(sent.sentAt);

    const link = quoteLink(ctx, sent) ?? '';
    const token = link.slice(link.lastIndexOf('/') + 1);
    expect(recordTrackingHit(ctx, token)).toBeNull();
    expect(quoteForToken(ctx, token)?.id).toBe(q.id);
    expect(quoteForToken(ctx, 'forged.x')).toBeNull();
    expect(
      quoteForToken(
        ctx,
        signTrackingToken(ctx, { kind: 'quote', contactId: ann.id, messageId: 'gone' }),
      ),
    ).toBeNull();
    expect(
      err(() => answerQuote(ctx, 'forged.x', { decision: 'accepted', name: 'Ann' })).code,
    ).toBe('VALIDATION');
    expect(err(() => answerQuote(ctx, token, { decision: 'accepted', name: '  ' })).code).toBe(
      'VALIDATION',
    );
    const accepted = answerQuote(ctx, token, {
      decision: 'accepted',
      name: 'Ann Lee',
      note: ' Yes please ',
    });
    expect(accepted).toMatchObject({
      status: 'accepted',
      decidedBy: 'Ann Lee',
      decisionNote: 'Yes please',
    });
    // Answering the same again is harmless; changing your mind is not possible.
    expect(answerQuote(ctx, token, { decision: 'accepted', name: 'Ann' }).decidedBy).toBe(
      'Ann Lee',
    );
    expect(err(() => answerQuote(ctx, token, { decision: 'declined', name: 'Ann' })).code).toBe(
      'CONFLICT',
    );
    expect(getDeal(ctx, deal.id).amountCents).toBe(10260);
    expect(types(ctx, ann.id)).toEqual(expect.arrayContaining(['quote.sent', 'quote.accepted']));
    await expect(sendQuote(ctx, mail, q.id)).rejects.toThrow('accepted');
  });

  it('expires quotes past their last day, and explains what can’t be sent', async () => {
    const { ctx, ann } = setup();
    const q = createQuote(ctx, {
      title: 'Q',
      contactId: ann.id,
      validDays: 2,
      lines: [{ name: 'x', unitPrice: 10, quantity: 1 }],
    });
    await expect(
      sendQuote(
        ctx,
        mailbox(),
        createQuote(ctx, { title: 'Nobody', lines: [{ name: 'x', unitPrice: 1, quantity: 1 }] }).id,
      ),
    ).rejects.toThrow('no contact');
    await sendQuote(ctx, mailbox(), q.id);
    ctx.advance(3 * DAY);
    expect(
      err(() => decideQuote(ctx, q.id, { decision: 'accepted', by: 'Sam' })).message,
    ).toContain('expired');
    expect(getQuote(ctx, q.id).status).toBe('expired');
    expect(expireQuotes(ctx)).toBe(0);
    const late = createQuote(ctx, {
      title: 'Late',
      contactId: ann.id,
      validDays: 1,
      lines: [{ name: 'x', unitPrice: 10, quantity: 1 }],
    });
    ctx.advance(2 * DAY);
    await expect(sendQuote(ctx, mailbox(), late.id)).rejects.toThrow('expired');
    // Without a public address, the email asks for a reply instead.
    const ctx2 = setup({ publicBaseUrl: undefined }).ctx;
    ctx2.db.prepare("DELETE FROM workspace_meta WHERE key = 'settings'").run();
    saveSettings(ctx2, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const bo = createContact(ctx2, { email: 'bo@mail.example' });
    const q2 = createQuote(ctx2, {
      title: 'Q',
      contactId: bo.id,
      validDays: 0,
      lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
    });
    const mail = mailbox();
    await sendQuote(ctx2, mail, q2.id);
    expect(mail.sent[0]?.text).toContain('Hi there,');
    expect(mail.sent[0]?.text).toContain('To accept, just reply to this email.');
    expect(mail.sent[0]?.text).not.toContain('valid until');
    expect(quoteLink(ctx2, getQuote(ctx2, q2.id))).toBeNull();
    // Declining by the team, without a deal.
    expect(decideQuote(ctx2, q2.id, { decision: 'declined', by: 'Sam' }).status).toBe('declined');
  });

  it('won’t email the do-not-send list, and reports a failed send', async () => {
    const { ctx, ann } = setup();
    const q = createQuote(ctx, {
      title: 'Q',
      contactId: ann.id,
      lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
    });
    await expect(sendQuote(ctx, mailbox(true), q.id)).rejects.toThrow('mailbox down');
    expect(getQuote(ctx, q.id).status).toBe('draft');
    suppress(ctx, 'email', 'ann@mail.example', 'hard_bounce');
    await expect(sendQuote(ctx, mailbox(), q.id)).rejects.toThrow('do-not-send');
    await expect(sendQuote(makeCtx(), mailbox(), q.id)).rejects.toThrow('business details');
  });
});

/** Sends a quote by marking it sent directly (for tests that don't need the email). */
function decideAfterSend(ctx: TestCtx, id: string) {
  ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(id);
}

describe('invoices', () => {
  it('turns an accepted quote into an invoice once', () => {
    const { ctx, ann, roses } = setup();
    const q = createQuote(ctx, {
      title: 'Q',
      contactId: ann.id,
      notes: 'Thanks',
      lines: [{ productId: roses.id, quantity: 2 }],
    });
    expect(err(() => invoiceFromQuote(ctx, q.id)).code).toBe('CONFLICT');
    decideAfterSend(ctx, q.id);
    decideQuote(ctx, q.id, { decision: 'accepted', by: 'Sam' });
    const inv = invoiceFromQuote(ctx, q.id, { dueDays: 7 });
    expect(inv).toMatchObject({
      number: 1001,
      status: 'draft',
      quoteId: q.id,
      contactId: ann.id,
      totalCents: 10800,
      balanceCents: 10800,
      dueDays: 7,
      notes: 'Thanks',
      overdue: false,
    });
    expect(inv.lines.map((l) => l.name)).toEqual(['Rose bouquet']);
    expect(invoiceFromQuote(ctx, q.id).id).toBe(inv.id);
    expect(
      err(() =>
        invoiceFromQuote(
          ctx,
          createQuote(ctx, { title: 'Z', lines: [{ name: 'x', unitPrice: 1, quantity: 1 }] }).id,
          { dueDays: 999 },
        ),
      ).code,
    ).toBe('CONFLICT');
    const q3 = createQuote(ctx, { title: 'Q3', lines: [{ name: 'x', unitPrice: 1, quantity: 1 }] });
    decideAfterSend(ctx, q3.id);
    decideQuote(ctx, q3.id, { decision: 'accepted', by: 'Sam' });
    expect(err(() => invoiceFromQuote(ctx, q3.id, { dueDays: 999 })).code).toBe('VALIDATION');
    expect(invoiceFromQuote(ctx, q3.id, { notes: null }).notes).toBeNull();
  });

  it('issues, takes part and full payments, and lists what is owed', () => {
    const { ctx, ann } = setup();
    const deal = createDeal(ctx, { name: 'Order', contactId: ann.id, currency: 'USD' });
    const inv = createInvoice(ctx, {
      dealId: deal.id,
      lines: [{ name: 'Flowers', unitPrice: 100, quantity: 1, taxPercent: 10 }],
    });
    expect(inv).toMatchObject({
      currency: 'USD',
      contactId: ann.id,
      dealId: deal.id,
      totalCents: 11000,
      dueDays: 14,
    });
    expect(err(() => recordPayment(ctx, inv.id, { amount: 10, method: 'cash' })).code).toBe(
      'CONFLICT',
    );
    const open = issueInvoice(ctx, inv.id);
    expect(open).toMatchObject({ status: 'open', issueDate: '2026-12-03', dueDate: '2026-12-17' });
    expect(issueInvoice(ctx, inv.id).issueDate).toBe('2026-12-03');
    expect(err(() => updateInvoice(ctx, inv.id, { notes: 'x' })).code).toBe('CONFLICT');
    expect(
      err(() => {
        deleteInvoice(ctx, inv.id);
      }).code,
    ).toBe('CONFLICT');
    const part = recordPayment(ctx, inv.id, {
      amount: 60,
      method: 'bank_transfer',
      reference: 'BANK-1',
    });
    expect(part).toMatchObject({ status: 'open', paidCents: 6000, balanceCents: 5000 });
    expect(
      recordPayment(ctx, inv.id, { amount: 60, method: 'bank_transfer', reference: 'BANK-1' })
        .paidCents,
    ).toBe(6000);
    expect(err(() => recordPayment(ctx, inv.id, { amount: 51, method: 'cash' })).message).toContain(
      '$50.00 still owed',
    );
    expect(err(() => recordPayment(ctx, inv.id, { amount: 0, method: 'cash' })).code).toBe(
      'VALIDATION',
    );
    expect(err(() => voidInvoice(ctx, inv.id)).code).toBe('CONFLICT');
    expect(
      err(() =>
        recordPayment(ctx, inv.id, { amount: 1, method: 'cash', paidAt: '2027-01-01T00:00:00Z' }),
      ).message,
    ).toContain('future');
    expect(receivables(ctx)).toEqual([{ currency: 'USD', openCents: 5000, overdueCents: 0 }]);
    const paid = recordPayment(ctx, inv.id, {
      amount: 50,
      method: 'card',
      paidAt: '2026-12-02T10:00:00Z',
    });
    expect(paid).toMatchObject({
      status: 'paid',
      balanceCents: 0,
      paidAt: '2026-12-02T10:00:00.000Z',
    });
    expect(listPayments(ctx, inv.id).map((p) => [p.amountCents, p.method, p.reference])).toEqual([
      [5000, 'card', null],
      [6000, 'bank_transfer', 'BANK-1'],
    ]);
    expect(types(ctx, ann.id)).toEqual(
      expect.arrayContaining(['invoice.issued', 'payment.received', 'invoice.paid']),
    );
    expect(receivables(ctx)).toEqual([]);
    expect(findInvoiceByNumber(ctx, 1001)?.id).toBe(inv.id);
    expect(findInvoiceByNumber(ctx, 5)).toBeNull();
    expect(err(() => getInvoice(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('changes and deletes drafts, voids unpaid invoices', () => {
    const { ctx, ann } = setup();
    const acme = createCompany(ctx, { name: 'Acme' });
    const inv = createInvoice(ctx, { lines: [{ name: 'x', unitPrice: 10, quantity: 2 }] });
    expect(inv.contactId).toBeNull();
    const changed = updateInvoice(ctx, inv.id, {
      contactId: ann.id,
      companyId: acme.id,
      dueDays: 30,
      notes: 'Bank: 12-34-56',
    });
    expect(changed).toMatchObject({
      contactId: ann.id,
      companyId: acme.id,
      dueDays: 30,
      notes: 'Bank: 12-34-56',
      totalCents: 2000,
    });
    const relined = updateInvoice(ctx, inv.id, {
      currency: 'EUR',
      lines: [{ name: 'y', unitPrice: 5, quantity: 1 }],
      notes: null,
    });
    expect(relined).toMatchObject({ currency: 'EUR', totalCents: 500, notes: null });
    expect(err(() => updateInvoice(ctx, inv.id, { currency: 'USD' })).code).toBe('VALIDATION');
    expect(err(() => updateInvoice(ctx, inv.id, { dealId: 'nope' })).code).toBe('NOT_FOUND');
    expect(err(() => updateInvoice(ctx, inv.id, { companyId: 'nope' })).code).toBe('NOT_FOUND');
    expect(err(() => updateInvoice(ctx, inv.id, { contactId: 'nope' })).code).toBe('NOT_FOUND');
    expect(
      err(() =>
        createInvoice(ctx, {
          companyId: 'nope',
          lines: [{ name: 'x', unitPrice: 1, quantity: 1 }],
        }),
      ).code,
    ).toBe('NOT_FOUND');
    expect(err(() => voidInvoice(ctx, inv.id)).message).toContain('Delete a draft');
    issueInvoice(ctx, inv.id);
    expect(voidInvoice(ctx, inv.id)).toMatchObject({ status: 'void', balanceCents: 0 });
    expect(voidInvoice(ctx, inv.id).status).toBe('void');
    expect(err(() => recordPayment(ctx, inv.id, { amount: 1, method: 'cash' })).code).toBe(
      'CONFLICT',
    );
    const free = createInvoice(ctx, { lines: [{ name: 'Gift', unitPrice: 0, quantity: 1 }] });
    expect(err(() => issueInvoice(ctx, free.id)).code).toBe('VALIDATION');
    deleteInvoice(ctx, free.id);
    expect(listInvoices(ctx).map((i) => i.status)).toEqual(['void']);
  });

  it('flags overdue invoices once', () => {
    const { ctx, ann } = setup();
    const inv = createInvoice(ctx, {
      contactId: ann.id,
      dueDays: 1,
      lines: [{ name: 'x', unitPrice: 10, quantity: 1 }],
    });
    issueInvoice(ctx, inv.id);
    const nobody = createInvoice(ctx, {
      dueDays: 0,
      currency: 'EUR',
      lines: [{ name: 'x', unitPrice: 5, quantity: 1 }],
    });
    issueInvoice(ctx, nobody.id);
    expect(checkOverdueInvoices(ctx)).toBe(0);
    ctx.advance(2 * DAY);
    expect(getInvoice(ctx, inv.id).overdue).toBe(true);
    expect(listInvoices(ctx, { overdue: true })).toHaveLength(2);
    expect(listInvoices(ctx, { overdue: false })).toHaveLength(0);
    // A long list comes in parts, the newest first, also when only the late ones show.
    const newest = listInvoices(ctx)[0]?.id;
    expect(listInvoices(ctx, { latest: 1 }).map((i) => i.id)).toEqual([newest]);
    expect(listInvoices(ctx, { overdue: true, latest: 1 }).map((i) => i.id)).toEqual([newest]);
    expect(listInvoices(ctx, { contactId: ann.id, status: 'open' })).toHaveLength(1);
    expect(checkOverdueInvoices(ctx)).toBe(2);
    expect(checkOverdueInvoices(ctx)).toBe(0);
    expect(types(ctx, ann.id)).toContain('invoice.overdue');
    expect(receivables(ctx)).toEqual([
      { currency: 'EUR', openCents: 500, overdueCents: 500 },
      { currency: 'GBP', openCents: 1000, overdueCents: 1000 },
    ]);
  });

  it('emails the invoice, issuing a draft, with the amount due and pay link', async () => {
    const { ctx, ann, roses } = setup({ replyTo: 'accounts@bloom.example' });
    const inv = createInvoice(ctx, {
      contactId: ann.id,
      notes: 'Bank: 12-34-56',
      lines: [{ productId: roses.id, quantity: 1 }],
    });
    const mail = mailbox();
    await sendInvoice(ctx, mail, inv.id);
    const email = mail.sent[0];
    expect(email?.subject).toBe('Invoice INV-1001 from Bloom');
    expect(email?.replyTo).toBe('accounts@bloom.example');
    expect(email?.text).toContain('dated 3 Dec 2026');
    expect(email?.text).toContain('Amount due: £54.00 by 17 Dec 2026.');
    expect(email?.text).toContain('Bank: 12-34-56');
    expect(email?.text).not.toContain('Pay now');
    expect(getInvoice(ctx, inv.id).status).toBe('open');
    recordPayment(ctx, inv.id, { amount: 4, method: 'cash' });
    ctx.db
      .prepare("UPDATE invoices SET payment_link_url = 'https://buy.stripe.com/x' WHERE id = ?")
      .run(inv.id);
    await sendInvoice(ctx, mail, inv.id);
    expect(mail.sent[1]?.text).toContain('Already paid: £4.00');
    expect(mail.sent[1]?.text).toContain('Pay now by card: https://buy.stripe.com/x');
    expect(mail.sent[1]?.html).toContain('href="https://buy.stripe.com/x"');
    expect(types(ctx, ann.id)).toContain('invoice.sent');
    recordPayment(ctx, inv.id, { amount: 50, method: 'cash' });
    await expect(sendInvoice(ctx, mail, inv.id)).rejects.toThrow('paid');
    const nobody = createInvoice(ctx, { lines: [{ name: 'x', unitPrice: 1, quantity: 1 }] });
    await expect(sendInvoice(ctx, mail, nobody.id)).rejects.toThrow('no contact');
  });
});

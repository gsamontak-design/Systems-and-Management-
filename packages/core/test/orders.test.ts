import { describe, expect, it } from 'vitest';
import {
  cancelOrder,
  createContact,
  createCreditNote,
  createInvoice,
  createQuote,
  decideQuote,
  deleteInvoice,
  getOrder,
  invoiceFromQuote,
  invoiceOrder,
  issueInvoice,
  listOrders,
  mergeContacts,
  orderFromQuote,
  setDelivered,
  updateInvoice,
  voidInvoice,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const c = createContact(ctx, { email: 'ann@x.example' });
  const quote = createQuote(ctx, {
    title: 'Wedding',
    contactId: c.id,
    lines: [
      { name: 'Table', quantity: 10, unitPrice: 20, taxPercent: 20 },
      { name: 'Arch', quantity: 1, unitPrice: 300, discountPercent: 10 },
    ],
  });
  const accept = (id = quote.id) => {
    ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(id);
    decideQuote(ctx, id, { decision: 'accepted', by: 'Ann' });
  };
  return { ctx, c, quote, accept };
}
const ids = (o: { lines: { id: string }[] }) => o.lines.map((l) => l.id) as [string, string];

describe('sales orders', () => {
  it('comes from an accepted quote, once, and follows deliveries', () => {
    const { ctx, c, quote, accept } = setup();
    expect(() => orderFromQuote(ctx, quote.id)).toThrow("hasn't been accepted");
    accept();
    const o = orderFromQuote(ctx, quote.id);
    expect(o).toMatchObject({ number: 1001, status: 'open', totalCents: quote.totalCents });
    expect(orderFromQuote(ctx, quote.id).id).toBe(o.id);
    const [table, arch] = ids(o);
    expect(setDelivered(ctx, o.id, [{ lineId: table, quantity: 4 }]).status).toBe('part_delivered');
    expect(() => setDelivered(ctx, o.id, [{ lineId: table, quantity: 11 }])).toThrow('Only 10');
    expect(() => setDelivered(ctx, o.id, [{ lineId: 'x', quantity: 1 }])).toThrow('not found');
    const twice = [
      { lineId: table, quantity: 1 },
      { lineId: table, quantity: 2 },
    ];
    expect(() => setDelivered(ctx, o.id, twice)).toThrow('there twice');
    const done = setDelivered(ctx, o.id, [
      { lineId: table, quantity: 10 },
      { lineId: arch, quantity: 1 },
    ]);
    expect(done.status).toBe('delivered');
    expect(() => cancelOrder(ctx, o.id)).toThrow('already delivered');
    expect(listOrders(ctx, { status: 'open' })).toEqual([]);
    expect(listOrders(ctx)).toHaveLength(1);
    const main = createContact(ctx, { email: 'ann2@x.example' });
    mergeContacts(ctx, main.id, c.id);
    expect(getOrder(ctx, o.id).contactId).toBe(main.id);
    expect(() => getOrder(ctx, 'nope')).toThrow('not found');
  });

  it('is invoiced in parts and never twice', () => {
    const { ctx, quote, accept } = setup();
    accept();
    const o = orderFromQuote(ctx, quote.id);
    const [table, arch] = ids(o);
    expect(() => invoiceFromQuote(ctx, quote.id)).toThrow('became order SO-1001');
    const a = invoiceOrder(ctx, o.id, { lines: [{ lineId: table, quantity: 4 }], dueDays: 5 });
    expect(a).toMatchObject({ totalCents: 9600, dueDays: 5, status: 'draft' });
    expect(() => invoiceOrder(ctx, o.id, { lines: [{ lineId: table, quantity: 7 }] })).toThrow(
      'Only 6 of "Table"',
    );
    expect(() => invoiceOrder(ctx, o.id, { lines: [{ lineId: arch, quantity: 0 }] })).toThrow(
      'Say how much',
    );
    const b = invoiceOrder(ctx, o.id);
    expect(a.totalCents + b.totalCents).toBe(quote.totalCents);
    expect(() => invoiceOrder(ctx, o.id)).toThrow('already invoiced');
    expect(getOrder(ctx, o.id).invoices.map((i) => i.number)).toEqual([a.number, b.number]);

    // Deleting a draft or voiding an invoice frees its lines; a credit note does not.
    deleteInvoice(ctx, a.id);
    expect(getOrder(ctx, o.id).lines.map((l) => l.invoiced)).toEqual([6, 1]);
    issueInvoice(ctx, b.id);
    createCreditNote(ctx, b.id, { amount: 1 });
    expect(getOrder(ctx, o.id).lines[0]?.invoiced).toBe(6);
    const again = issueInvoice(ctx, invoiceOrder(ctx, o.id).id);
    voidInvoice(ctx, again.id);
    expect(getOrder(ctx, o.id).lines[0]?.invoiced).toBe(6);
  });

  it('keeps an order’s lines on the drafts made from it', () => {
    const { ctx, quote, accept } = setup();
    accept();
    const o = orderFromQuote(ctx, quote.id);
    const inv = invoiceOrder(ctx, o.id);
    const table = { name: 'Table', quantity: 10, unitPrice: 18 };
    const arch = { name: 'Arch', quantity: 1, unitPrice: 300 };
    expect(() => updateInvoice(ctx, inv.id, { lines: [table] })).toThrow('keep 1 × "Arch"');
    const extra = { name: 'Delivery', quantity: 1, unitPrice: 15 };
    expect(updateInvoice(ctx, inv.id, { lines: [extra, table, arch] }).lines).toHaveLength(3);
    expect(updateInvoice(ctx, inv.id, { notes: 'Thanks' }).notes).toBe('Thanks');
  });

  it('does not mix with invoicing the quote directly', () => {
    const { ctx, quote, accept } = setup();
    accept();
    const o = orderFromQuote(ctx, quote.id);
    expect(cancelOrder(ctx, o.id).status).toBe('cancelled');
    expect(cancelOrder(ctx, o.id).status).toBe('cancelled');
    expect(() => invoiceOrder(ctx, o.id)).toThrow('was cancelled');
    // Nothing was invoiced from the cancelled order, so the quote can be.
    expect(invoiceFromQuote(ctx, quote.id).totalCents).toBe(quote.totalCents);

    const second = createQuote(ctx, {
      title: 'B',
      lines: [{ name: 'X', quantity: 1, unitPrice: 5 }],
    });
    accept(second.id);
    invoiceFromQuote(ctx, second.id);
    expect(() => orderFromQuote(ctx, second.id)).toThrow('already on invoice');
    expect(createInvoice(ctx, { lines: [{ name: 'X', quantity: 1, unitPrice: 5 }] }).number).toBe(
      1003,
    );
  });
});

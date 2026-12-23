import { describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createInvoice,
  eInvoice,
  eInvoiceView,
  eraseContact,
  exportContactData,
  issueInvoice,
  mergeCompanies,
  recordPayment,
  saveEInvoiceBuyer,
  saveEInvoiceSeller,
  voidInvoice,
  type Ctx,
  type InvoiceInput,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const address = { street: 'Hauptstr. 1', city: 'Berlin', postcode: '10115', country: 'de' };
const seller = { name: 'Bloom GmbH', vatId: 'de 123.456.789', ...address };
const buyer = { name: 'Acme & <Sons>', vatId: 'FR12345678901', ...address, country: 'FR' };

function issued(ctx: Ctx, lines: InvoiceInput['lines'], more: Partial<InvoiceInput> = {}) {
  const contact = createContact(ctx, { email: `${ctx.newId()}@m.example`, firstName: 'Eva' });
  return issueInvoice(
    ctx,
    createInvoice(ctx, { contactId: contact.id, currency: 'EUR', lines, ...more }).id,
  );
}
function ready(lines: InvoiceInput['lines'], more: Partial<InvoiceInput> = {}) {
  const ctx = makeCtx();
  const inv = issued(ctx, lines, more);
  saveEInvoiceSeller(ctx, seller);
  saveEInvoiceBuyer(ctx, inv.id, buyer);
  return { ctx, inv };
}

interface Node {
  name: string;
  attributes: string;
  text: string;
  children: Node[];
}
/** Reads the file back, and refuses one whose tags don't match up. */
function read(xml: string): Node {
  const root: Node = { name: '', attributes: '', text: '', children: [] };
  const open = [root];
  for (const m of xml.replace(/^<\?xml.*\?>\n/, '').matchAll(/<(\/?)([\w:]+)([^>]*)>|([^<]+)/g)) {
    const top = open.at(-1) ?? root;
    if (m[4] !== undefined) top.text += m[4];
    else if (m[1] === '/') {
      expect(m[2]).toBe(top.name);
      open.pop();
    } else {
      const node = { name: m[2] ?? '', attributes: m[3] ?? '', text: '', children: [] };
      top.children.push(node);
      open.push(node);
    }
  }
  expect(open).toHaveLength(1);
  return root.children[0] ?? root;
}
const all = (n: Node, path: string): Node[] =>
  path
    .split('/')
    .reduce<Node[]>(
      (at, name) => at.flatMap((x) => x.children.filter((c) => c.name.split(':')[1] === name)),
      [n],
    );
const text = (n: Node, path: string) => all(n, path)[0]?.text;
const cents = (n: Node, path: string) => Math.round(Number(text(n, path) ?? 0) * 100);

/** The standard's own sums: each total must follow from the ones before it. */
function checkTotals(n: Node) {
  const lines = all(n, 'InvoiceLine');
  const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
  for (const l of lines) {
    const off = sum(
      all(l, 'AllowanceCharge').map(
        (a) => cents(a, 'Amount') * (text(a, 'ChargeIndicator') === 'true' ? 1 : -1),
      ),
    );
    const price = cents(l, 'Price/PriceAmount');
    expect(price).toBeGreaterThanOrEqual(0);
    expect(Math.round(Number(text(l, 'InvoicedQuantity')) * price) + off).toBe(
      cents(l, 'LineExtensionAmount'),
    );
  }
  const total = (name: string) => cents(n, `LegalMonetaryTotal/${name}`);
  expect(total('LineExtensionAmount')).toBe(sum(lines.map((l) => cents(l, 'LineExtensionAmount'))));
  expect(total('TaxExclusiveAmount')).toBe(total('LineExtensionAmount'));
  const groups = all(n, 'TaxTotal/TaxSubtotal');
  for (const g of groups) {
    const same = (l: Node) =>
      text(l, 'Item/ClassifiedTaxCategory/ID') === text(g, 'TaxCategory/ID') &&
      text(l, 'Item/ClassifiedTaxCategory/Percent') === text(g, 'TaxCategory/Percent');
    expect(cents(g, 'TaxableAmount')).toBe(
      sum(lines.filter(same).map((l) => cents(l, 'LineExtensionAmount'))),
    );
    const rate = Number(text(g, 'TaxCategory/Percent') ?? 0);
    expect(cents(g, 'TaxAmount')).toBe(Math.round((cents(g, 'TaxableAmount') * rate) / 100));
  }
  expect(cents(n, 'TaxTotal/TaxAmount')).toBe(sum(groups.map((g) => cents(g, 'TaxAmount'))));
  expect(total('TaxInclusiveAmount')).toBe(
    total('TaxExclusiveAmount') + cents(n, 'TaxTotal/TaxAmount'),
  );
  expect(total('PayableAmount')).toBe(
    total('TaxInclusiveAmount') - total('PrepaidAmount') + total('PayableRoundingAmount'),
  );
}

describe('441: e-invoices', () => {
  it('writes what the standard needs, in its order, with totals that add up', () => {
    const { ctx, inv } = ready([
      {
        name: 'Work & <care>',
        quantity: 2.5,
        unitPrice: 33.33,
        taxPercent: 19,
        discountPercent: 10,
      },
      { name: 'Book', description: 'Blue', quantity: 1, unitPrice: 20, taxPercent: 7 },
      { name: 'Pen', quantity: 1, unitPrice: 1.01, taxPercent: 19 },
    ]);
    saveEInvoiceSeller(ctx, { ...seller, iban: 'DE89 3704 0044 0532 0130 00' });
    saveEInvoiceBuyer(ctx, inv.id, { ...buyer, reference: 'PO-7' });
    recordPayment(ctx, inv.id, { amount: 10, method: 'cash' });
    const file = eInvoice(ctx, inv.id);
    expect(file.name).toBe(`INV-${String(inv.number)}.xml`);
    const n = read(file.text);
    checkTotals(n);
    expect(n.children.map((c) => c.name.split(':')[1])).toEqual([
      'CustomizationID',
      'ID',
      'IssueDate',
      'DueDate',
      'InvoiceTypeCode',
      'DocumentCurrencyCode',
      'BuyerReference',
      'AccountingSupplierParty',
      'AccountingCustomerParty',
      'PaymentMeans',
      'TaxTotal',
      'LegalMonetaryTotal',
      'InvoiceLine',
      'InvoiceLine',
      'InvoiceLine',
    ]);
    expect(text(n, 'CustomizationID')).toBe('urn:cen.eu:en16931:2017');
    expect(text(n, 'IssueDate')).toMatch(/^\d{4}-\d\d-\d\d$/);
    expect(text(n, 'AccountingSupplierParty/Party/PartyTaxScheme/CompanyID')).toBe('DE123456789');
    expect(text(n, 'AccountingCustomerParty/Party/PartyName/Name')).toBe('Acme &amp; &lt;Sons&gt;');
    expect(text(n, 'PaymentMeans/PayeeFinancialAccount/ID')).toBe('DE89370400440532013000');
    expect(cents(n, 'LegalMonetaryTotal/PrepaidAmount')).toBe(1000);
    expect(cents(n, 'LegalMonetaryTotal/PayableAmount')).toBe(inv.totalCents - 1000);
    expect(all(n, 'InvoiceLine')[0]?.children[1]?.text).toBe('2.5');
  });

  it('shows a cent of difference as rounding, so the total stays what was agreed', () => {
    const line = { name: 'Small', quantity: 1, unitPrice: 0.03, taxPercent: 19 };
    const { ctx, inv } = ready([line, line, line]);
    expect(eInvoiceView(ctx, inv.id).rounding).not.toBe(0);
    const n = read(eInvoice(ctx, inv.id).text);
    checkTotals(n);
    expect(cents(n, 'LegalMonetaryTotal/PayableAmount')).toBe(inv.totalCents);
  });

  it('says why there is no VAT, and leaves VAT numbers out where the standard wants that', () => {
    const { ctx, inv } = ready([{ name: 'Course', quantity: 1, unitPrice: 100 }], {
      currency: 'USD',
    });
    expect(() => eInvoice(ctx, inv.id)).toThrow(/Say why/);
    const exempt = read(eInvoice(ctx, inv.id, { noVat: 'E', reason: 'Art. 132' }).text);
    checkTotals(exempt);
    expect(text(exempt, 'TaxTotal/TaxSubtotal/TaxCategory/TaxExemptionReason')).toBe('Art. 132');
    expect(text(exempt, 'TaxTotal/TaxSubtotal/TaxCategory/Percent')).toBe('0');
    const reverse = read(eInvoice(ctx, inv.id, { noVat: 'AE' }).text);
    expect(text(reverse, 'TaxTotal/TaxSubtotal/TaxCategory/TaxExemptionReason')).toMatch(/reverse/);
    const zero = read(eInvoice(ctx, inv.id, { noVat: 'Z' }).text);
    expect(all(zero, 'TaxTotal/TaxSubtotal/TaxCategory/TaxExemptionReason')).toEqual([]);

    expect(() => eInvoice(ctx, inv.id, { noVat: 'O' })).toThrow(/registration number/);
    saveEInvoiceSeller(ctx, {
      ...seller,
      vatId: '',
      registrationId: 'HRB 1',
      iban: 'DE89370400440532013000',
    });
    const outside = read(eInvoice(ctx, inv.id, { noVat: 'O' }).text);
    checkTotals(outside);
    expect(all(outside, 'AccountingCustomerParty/Party/PartyTaxScheme')).toEqual([]);
    expect(all(outside, 'TaxTotal/TaxSubtotal/TaxCategory/Percent')).toEqual([]);
    expect(text(outside, 'PaymentMeans/PaymentMeansCode')).toBe('30');
    expect(() => eInvoice(ctx, inv.id, { noVat: 'E' })).toThrow(/Your VAT number/);
    saveEInvoiceSeller(ctx, seller);
    saveEInvoiceBuyer(ctx, inv.id, { ...buyer, vatId: null });
    expect(() => eInvoice(ctx, inv.id, { noVat: 'AE' })).toThrow(/customer’s VAT number/);
  });

  it('refuses what can’t be an e-invoice, and wrong details', () => {
    const ctx = makeCtx();
    const contact = createContact(ctx, { email: 'a@m.example' });
    const mixed = [
      { name: 'A', quantity: 1, unitPrice: 1, taxPercent: 19 },
      { name: 'B', quantity: 1, unitPrice: 1 },
    ];
    const draft = createInvoice(ctx, { contactId: contact.id, lines: mixed });
    expect(() => eInvoice(ctx, draft.id)).toThrow(/Issue the invoice first/);
    issueInvoice(ctx, draft.id);
    expect(() => eInvoice(ctx, draft.id)).toThrow(/your own details/);
    saveEInvoiceSeller(ctx, seller);
    expect(() => eInvoice(ctx, draft.id)).toThrow(/customer’s details/);
    saveEInvoiceBuyer(ctx, draft.id, buyer);
    expect(() => eInvoice(ctx, draft.id, { noVat: 'O' })).toThrow(/can’t have lines with VAT/);
    expect(() => saveEInvoiceSeller(ctx, { ...seller, vatId: '123' })).toThrow(/country first/);
    expect(() => saveEInvoiceSeller(ctx, { ...seller, iban: 'DE00' })).toThrow(/IBAN/);
    expect(() => saveEInvoiceBuyer(ctx, draft.id, { ...buyer, country: 'France' })).toThrow(
      /two letters/,
    );
    voidInvoice(ctx, draft.id);
    expect(() => eInvoice(ctx, draft.id)).toThrow(/voided/);
  });

  it('keeps a company’s details for its next invoice, through a merge', () => {
    const ctx = makeCtx();
    const a = createCompany(ctx, { name: 'Acme' });
    const b = createCompany(ctx, { name: 'Acme Ltd' });
    const lines = [{ name: 'A', quantity: 1, unitPrice: 1, taxPercent: 19 }];
    const inv = issued(ctx, lines, { companyId: b.id });
    expect(eInvoiceView(ctx, inv.id).names.buyer).toBe('Acme Ltd');
    saveEInvoiceBuyer(ctx, inv.id, buyer);
    mergeCompanies(ctx, a.id, b.id);
    expect(eInvoiceView(ctx, issued(ctx, lines, { companyId: a.id }).id).buyer?.name).toBe(
      buyer.name,
    );
  });

  it('puts a person’s details in their export and forgets them when erased', () => {
    const { ctx, inv } = ready([{ name: 'A', quantity: 1, unitPrice: 1, taxPercent: 19 }]);
    const id = inv.contactId ?? '';
    expect(JSON.stringify(exportContactData(ctx, id))).toContain('Hauptstr. 1');
    const { email } = ctx.db.prepare('SELECT email FROM contacts WHERE id = ?').get(id) as {
      email: string;
    };
    eraseContact(ctx, id, email);
    expect(ctx.db.prepare('SELECT count(*) FROM e_invoice_buyers').pluck().get()).toBe(0);
  });
});

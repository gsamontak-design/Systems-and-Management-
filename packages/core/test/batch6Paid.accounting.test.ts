import { describe, expect, it } from 'vitest';
import {
  accountingExport,
  accountingPreview,
  accountingSetup,
  createContact,
  createCreditNote,
  createExpense,
  createInvoice,
  issueInvoice,
  markAccountingSent,
  recordPayment,
  saveAccountingSetup,
  unmarkAccountingSent,
  voidInvoice,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const all = { period: 'all_time' as const };
const codes = {
  currency: 'EUR', sales: '200', bank: '1200', expenses: '400', categories: { Travel: '493' },
  saleTax: { '1900': 'OUT19', '0': 'NONE', '700': 'OUT7' }, costTax: { '1900': 'IN19', '0': 'NONE' },
  customer: 'SAMWEB', supplier: 'SHOPS', receivable: 'Assets:Owed', payable: 'Liabilities:Owed',
}; // prettier-ignore

function books() {
  const ctx = makeCtx();
  const ann = createContact(ctx, { firstName: 'Ann', lastName: '=Lee', email: 'ann@mail.example' });
  const invoice = (lines: { name: string; quantity: number; unitPrice: number; taxPercent?: number; discountPercent?: number }[], currency = 'EUR') =>
    issueInvoice(ctx, createInvoice(ctx, { contactId: ann.id, currency, lines }).id); // prettier-ignore
  const one = invoice([
    { name: 'Roses, red', quantity: 3, unitPrice: 3.33, taxPercent: 19 },
    { name: 'Vase', quantity: 1, unitPrice: 10, taxPercent: 7 },
  ]);
  recordPayment(ctx, one.id, { amount: 12, method: 'cash' });
  createCreditNote(ctx, one.id, { amount: 5 });
  createExpense(ctx, { amount: 20, currency: 'EUR', category: 'Travel', note: 'Train' });
  return { ctx, ann, invoice, one };
}
const rows = (text: string | undefined) => (text ?? '').trimEnd().split('\r\n');

describe('accounting files', () => {
  it('asks for the codes once and refuses files without them', () => {
    const { ctx } = books();
    expect(accountingSetup(ctx, 'sage')).toMatchObject({ sales: '', dates: 'dmy' });
    saveAccountingSetup(ctx, 'sage', { currency: 'EUR' });
    expect(accountingPreview(ctx, 'sage', all).missing).toContain('tax code for sales with 19%');
    expect(() => accountingExport(ctx, 'sage', all)).toThrow('Fill these in first');
    saveAccountingSetup(ctx, 'sage', codes);
    expect(accountingSetup(ctx, 'sage').sales).toBe('200');
    expect(accountingSetup(ctx, 'zoho').sales).toBe('');
    expect(accountingPreview(ctx, 'sage', all).missing).toEqual([]);
    for (const p of ['wave', 'other']) expect(() => accountingSetup(ctx, p)).toThrow();
    expect(() => saveAccountingSetup(ctx, 'sage', { customer: 'MORETHAN8' })).toThrow('8 characters'); // prettier-ignore
  });

  it('writes Sage 50 lines and says what Sage can’t take', () => {
    const { ctx, invoice } = books();
    invoice([{ name: 'Pounds', quantity: 1, unitPrice: 5 }], 'GBP');
    saveAccountingSetup(ctx, 'sage', codes);
    const { files } = accountingExport(ctx, 'sage', all);
    const lines = rows(files['audit-trail-transactions.csv']).slice(1);
    expect(lines.map((l) => l.split(',')[0])).toEqual(['SI', 'SI', 'SC', 'SC', 'SA', 'BP']);
    expect(lines[0]).toMatch(/^SI,SAMWEB,200,,\d\d\/\d\d\/\d{4},INV-1001,"Ann =Lee: 3 x Roses, red",9\.99,OUT19,1\.90$/); // prettier-ignore
    expect(lines.at(-1)).toMatch(/^BP,1200,493,/);
    const { byHand } = accountingPreview(ctx, 'sage', all);
    expect(byHand.map((b) => [b.label, b.why])).toEqual([
      ['INV-1002', 'It is in GBP, and this file can only hold EUR.'],
    ]);
    expect(files['to-type-in-by-hand.csv']).toContain('INV-1002');
  });

  it('keeps to what QuickBooks, Zoho and GnuCash read', () => {
    const { ctx, invoice } = books();
    for (let i = 0; i < 100; i++) invoice([{ name: 'Rose', quantity: 1, unitPrice: 1, taxPercent: 19 }]); // prettier-ignore
    invoice([{ name: 'Rose', quantity: 1, unitPrice: 9 }, { name: 'Off', quantity: 1, unitPrice: 0 }]); // prettier-ignore
    for (const p of ['quickbooks', 'zoho', 'gnucash']) saveAccountingSetup(ctx, p, codes);
    const q = accountingExport(ctx, 'quickbooks', all).files;
    expect(rows(q['invoices-1.csv'])).toHaveLength(1 + 2 + 99);
    expect(rows(q['invoices-2.csv'])).toHaveLength(1 + 1 + 2);
    expect(accountingPreview(ctx, 'quickbooks', all).byHand[0]?.label).toBe('CN-1001');
    const z = accountingExport(ctx, 'zoho', all).files;
    expect(Object.keys(z).sort()).toEqual(['invoices.csv', 'to-type-in-by-hand.csv']);
    const g = accountingExport(ctx, 'gnucash', all).files;
    const [line = ''] = rows(g['invoices.csv']).slice(1);
    // 22 fields, no heading row.
    expect(line.split(',')).toHaveLength(22);
    expect(line).toMatch(
      /^INV-1001,[\d/]+,SAMWEB,,Ann =Lee,[\d/]+,Vase,,200,1,10\.00,,,,Y,N,OUT7,/,
    );
    expect(rows(g['bills.csv'])[0]).toContain(',SHOPS,');
  });

  it('gives Xero its 27 columns, one row for each line, without tax in the amounts', () => {
    const { ctx } = books();
    saveAccountingSetup(ctx, 'xero', codes);
    const { files } = accountingExport(ctx, 'xero', all);
    expect(Object.keys(files).sort()).toEqual(['invoices-1.csv', 'to-type-in-by-hand.csv']);
    const [head = '', first = '', second = ''] = rows(files['invoices-1.csv']);
    expect(head.split(',')).toHaveLength(27);
    expect(head).toMatch(/^\*ContactName,EmailAddress,.*,\*TaxType,.*,Currency,BrandingTheme$/);
    expect(first).toMatch(
      /^Ann =Lee,[^,]*,{9}INV-1001,,[\d/]+,[\d/]+,,"3 x Roses, red",1,9\.99,,200,OUT19,{5}EUR,$/,
    );
    expect(second).toContain('INV-1001');
  });

  it('puts nothing in twice, and tells what changed since', () => {
    const { ctx, invoice } = books();
    const second = invoice([{ name: 'Rose', quantity: 1, unitPrice: 8 }]);
    saveAccountingSetup(ctx, 'sage', codes);
    const seen = accountingPreview(ctx, 'sage', all).ready;
    const marks = seen.map(({ kind, id, cents }) => ({ kind, id, cents }));
    const stale = marks.map((m, i) => (i === 0 ? { ...m, cents: m.cents + 1 } : m));
    expect(markAccountingSent(ctx, 'sage', all, stale)).toEqual({
      marked: marks.length - 1,
      changed: 1,
    });
    expect(markAccountingSent(ctx, 'sage', all, marks).marked).toBe(1);
    const after = accountingPreview(ctx, 'sage', all);
    expect(after).toMatchObject({ ready: [], alreadySent: marks.length, changed: [] });
    expect(() => accountingExport(ctx, 'sage', all)).toThrow('nothing new');
    // Another program has its own marks.
    expect(accountingPreview(ctx, 'zoho', all).alreadySent).toBe(0);
    voidInvoice(ctx, second.id);
    const [gone, ...others] = accountingPreview(ctx, 'sage', all).changed;
    expect(others).toEqual([]);
    expect(gone).toMatchObject({ kind: 'invoice', label: 'INV-1002' });
    expect(gone?.what).toContain('taken back in SAM');
    expect(unmarkAccountingSent(ctx, 'sage', all)).toBe(marks.length - 1);
  });
});

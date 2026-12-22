import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { documentFacts, standsIn } from '../src/ai/documentFacts.js';
import type { ChatModel } from '../src/ai/model.js';
import { initWorkspace } from '../src/config/workspace.js';
import { createExpense, listExpenses } from '../src/revenue/expenses.js';
import {
  deleteExpenseAndReceipt,
  findDate,
  openReceipt,
  readReceipt,
  receiptFacts,
  saveReceipt,
} from '../src/revenue/receipts.js';
import { createSupplier } from '../src/revenue/suppliers.js';
import {
  isHeic,
  macPictureReader,
  readAnyDocument,
  type Readers,
} from '../src/service/readPictures.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx, tempDir } from './helpers.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3]);
const PDF = Buffer.from('%PDF-1.4');
const opts = { today: '2026-12-20', currency: 'GBP', monthFirst: false };

/** A reader that "sees" these lines, one under the other. */
const seeing = (lines: string[], pdf: string[] = ['']): Readers => ({
  pdf: () => Promise.resolve({ pages: pdf.length, text: pdf }),
  picture: () =>
    Promise.resolve([lines.map((text, i) => ({ text, x: 0, y: 0.95 - i * 0.05, h: 0.03 }))]),
});
const answering = (content: string): ChatModel => ({
  name: 'fake',
  chat: () => Promise.resolve({ content, toolCalls: [] }),
});

const RECEIPT = [
  'RECEIPT',
  'The Flower Market',
  '12 Covent Garden, London',
  'VAT No: GB 123 4567 89',
  'Date: 03/12/2026 14:05',
  'Roses 2 x 12.50 25.00',
  'Vase 10.00',
  'Subtotal 35.00',
  'VAT 20% 7.00',
  'TOTAL £42.00',
  'Card ending 4242',
];

function shop() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
    timezone: 'Europe/London',
  });
  return { ctx, ws: initWorkspace(tempDir('receipts'), { name: 'T' }) };
}

describe('what the rules find on a receipt', () => {
  it('shop, date, total, tax and currency, as written', () => {
    expect(receiptFacts(RECEIPT, opts)).toEqual({
      shop: { value: 'The Flower Market', written: 'The Flower Market' },
      date: { value: '2026-12-03', written: '03/12/2026' },
      totalCents: { value: 4200, written: '42.00' },
      taxCents: { value: 700, written: '7.00' },
      currency: { value: 'GBP', written: '£' },
    });
  });

  it('leaves out what is not there or not clear', () => {
    expect(receiptFacts(['1234', '99'], opts)).toEqual({
      shop: null,
      date: null,
      totalCents: null,
      taxCents: null,
      currency: null,
    });
    const two = receiptFacts(['Cafe', 'VAT A 1.00', 'VAT B 2.00', 'Total', '12.00'], opts);
    expect(two.taxCents).toBeNull();
    expect(two.totalCents?.value).toBe(1200);
    expect(receiptFacts(['Total', 'Thank you 12'], opts).totalCents).toBeNull();
    expect(receiptFacts(['Total 0.00'], opts).totalCents).toBeNull();
    // "$" is one's own dollar at home, and unknown elsewhere.
    expect(receiptFacts(['Total $5.00'], opts).currency).toBeNull();
    expect(receiptFacts(['Total $5.00'], { ...opts, currency: 'AUD' }).currency?.value).toBe('AUD');
    expect(receiptFacts(['Total 5.00 CHF'], opts).currency?.value).toBe('CHF');
  });

  it('reads dates the ways people write them, never one in the future', () => {
    const read = (t: string, monthFirst = false) => findDate(t, '2026-12-20', monthFirst)?.value;
    expect(read('2026-11-30')).toBe('2026-11-30');
    expect(read('03.12.26')).toBe('2026-12-03');
    expect(read('03/12/2026', true)).toBe('2026-03-12');
    expect(read('11/30/2026')).toBe('2026-11-30');
    expect(read('3rd Dec 2026')).toBe('2026-12-03');
    expect(read('December 3, 2026')).toBe('2026-12-03');
    expect(read('Use by 01/01/2030, bought 02/12/2026')).toBe('2026-12-02');
    expect(read('31/02/2026')).toBeUndefined();
    expect(read('01/01/1999')).toBeUndefined();
  });
});

describe('facts the AI copies out', () => {
  it('count only when they stand in the text, whole', async () => {
    expect(standsIn('42.00', 'TOTAL 42.00.')).toBe(true);
    expect(standsIn('42', 'TOTAL 42.00')).toBe(false);
    expect(standsIn('12', 'no 3,012')).toBe(false);
    expect(standsIn('INV 7', 'inv   7 paid')).toBe(true);
    expect(standsIn('Ann', 'Annex')).toBe(false);
    expect(standsIn(' ', 'x')).toBe(false);
    const model = answering('{"number": "INV-7", "total": 99, "date": "tomorrow", "x": null}');
    const wanted = ['number', 'total', 'date', 'x'].map((name) => ({ name }));
    expect(await documentFacts(model, `INV-7 ${'long '.repeat(2000)} end`, wanted)).toEqual({
      number: 'INV-7',
      total: null,
      date: null,
      x: null,
    });
  });
});

describe('an expense from a receipt', () => {
  const file = { name: '../../my receipt.exe', data: PNG.toString('base64') };

  it('reads a photo, fills gaps with the AI, and finds the supplier', async () => {
    const { ctx } = shop();
    const supplier = createSupplier(ctx, { name: 'the flower market' });
    const all = await readReceipt(ctx, file, seeing(RECEIPT), null);
    expect(all).toMatchObject({ readable: true, supplierId: supplier.id });

    const poor = ['4711', 'Paid by card 18.40', 'VAT incl', 'on 3 nov 2026?'];
    const ai = answering('{"shop": "Made Up Ltd", "total": "18.40", "tax": "3.07"}');
    expect(await readReceipt(ctx, file, seeing(poor), ai)).toMatchObject({
      totalCents: { value: 1840, written: '18.40' },
      taxCents: null,
      date: { value: '2026-11-03' },
    });
    // The AI being off or confused only leaves gaps.
    const broken = await readReceipt(ctx, file, seeing(poor), answering('no idea'));
    expect(broken.totalCents).toBeNull();
    const day = await readReceipt(
      ctx,
      file,
      seeing(['99', 'Bought 2026 . 12 . 01', 'cash 5.00']),
      answering('{"shop":"","date":"2026 . 12 . 01","total":"5.00"}'),
    );
    expect(day).toMatchObject({ shop: null, date: null, totalCents: { value: 500 } });
    const blank = await readReceipt(ctx, file, seeing([]), ai);
    expect(blank).toMatchObject({ readable: false, shop: null });
    await expect(
      readReceipt(ctx, { name: 'a.txt', data: 'aGk=' }, seeing([]), null),
    ).rejects.toThrow('Choose a photo');
  });

  it('is saved with its picture once checked, and warns about one like it', () => {
    const { ctx, ws } = shop();
    const expense = { amount: 42, spentOn: '2026-12-01', category: 'Flowers' };
    const receipt = { file, expense, shop: 'The Flower Market', tax: 7 };
    const first = saveReceipt(ctx, ws, receipt);
    if (!('saved' in first)) throw new Error('not saved');
    expect(first.saved).toMatchObject({
      receiptName: 'my receipt.png',
      shop: 'The Flower Market',
      taxCents: 700,
    });
    expect(openReceipt(ctx, ws, first.saved.id)).toEqual({ name: 'my receipt.png', bytes: PNG });

    // The same picture, whatever the amount; and the same amount on the same day.
    expect(saveReceipt(ctx, ws, { ...receipt, expense: { ...expense, amount: 9 } })).toEqual({
      duplicates: ['Flowers, £42.00, 1 Dec 2026'],
    });
    const other = { name: 'b.pdf', data: PDF.toString('base64') };
    expect(saveReceipt(ctx, ws, { ...receipt, file: other })).toHaveProperty('duplicates');
    expect(listExpenses(ctx, {})).toHaveLength(1);
    expect(readdirSync(ws.path('files'))).toHaveLength(1);
    expect(saveReceipt(ctx, ws, { file: other, expense, sure: true })).toHaveProperty('saved');
    expect(() => saveReceipt(ctx, ws, { ...receipt, tax: 42, sure: true })).toThrow('less than');
    expect(readdirSync(ws.path('files'))).toHaveLength(2);

    expect(() => {
      deleteExpenseAndReceipt(ctx, undefined, first.saved.id);
    }).toThrow('SAM app');
    deleteExpenseAndReceipt(ctx, ws, first.saved.id);
    expect(readdirSync(ws.path('files'))).toHaveLength(1);
    const plain = createExpense(ctx, expense);
    expect(() => openReceipt(ctx, ws, plain.id)).toThrow();
    deleteExpenseAndReceipt(ctx, undefined, plain.id);
  });
});

describe('reading any document', () => {
  it('goes by what a file is: text, scans, photos', async () => {
    const r = seeing(['from the picture'], ['Typed line']);
    expect(await readAnyDocument('a.pdf', PDF, r)).toEqual(['Typed line']);
    expect(await readAnyDocument('a.pdf', PDF, seeing(['Scanned']))).toEqual(['Scanned']);
    expect(await readAnyDocument('a.txt', PNG, r)).toEqual(['from the picture']);
    expect(await readAnyDocument('a.txt', Buffer.from('one\r\ntwo'), r)).toEqual(['one', 'two']);
    await expect(readAnyDocument('a.txt', Buffer.from('a\0b'), r)).rejects.toThrow('not a text');
    await expect(readAnyDocument('a.zip', Buffer.from('zip'), r)).rejects.toThrow('can read');
    const heic = Buffer.from('\0\0\0\x18ftypheic', 'latin1');
    expect(isHeic(heic)).toBe(true);
    expect(await readAnyDocument('IMG.HEIC', heic, r)).toEqual(['from the picture']);
  });

  it('runs the Mac’s own reader on a file of its own, gone afterwards', async () => {
    const folder = tempDir('reader');
    const said = macPictureReader(folder, { platform: 'darwin', program: '/bin/echo' });
    // echo gives back the script, which is no answer.
    await expect(said(PNG)).rejects.toThrow('could not be read');
    await expect(
      macPictureReader(folder, { platform: 'darwin', program: '/usr/bin/false' })(PNG),
    ).rejects.toThrow('could not be read');
    expect(readdirSync(folder)).toEqual([]);
    expect(existsSync(folder)).toBe(true);
    expect(() => macPictureReader(folder, { platform: 'linux' })(PNG)).toThrow('on a Mac');
  });
});

import { writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createCreditNote,
  createInvoice,
  createQuote,
  creditNotePdf,
  invoicePdf,
  issueInvoice,
  quotePdf,
  recordPayment,
  saveSettings,
  type Ctx,
} from '../src/index.js';
import { PdfWriter, printable, textWidth, wrapText } from '../src/revenue/pdf.js';
import { makeCtx } from './helpers.js';
import { withoutMac } from './batch3Signing.helpers.js';

/** Every page's drawing commands, with the plain text strings readable again. */
function pagesOf(bytes: Buffer): string[] {
  const raw = bytes.toString('latin1');
  return [...raw.matchAll(/\/Contents (\d+) 0 R/g)].map((m) => {
    const at = raw.indexOf(`\n${m[1] ?? ''} 0 obj`);
    const start = raw.indexOf('stream\n', at) + 7;
    const size = Number(/\/Length (\d+)/.exec(raw.slice(at, start))?.[1]);
    const ops = inflateSync(bytes.subarray(start, start + size)).toString('latin1');
    return ops.replace(/<([0-9A-F]+)>/g, (_, h: string) =>
      Buffer.from(h, 'hex').toString('latin1'),
    );
  });
}
const keep = (name: string, bytes: Buffer) => {
  const dir = process.env.SAM_PDF_OUT;
  if (dir !== undefined) writeFileSync(`${dir}/${name}`, bytes);
};

function setup(): { ctx: Ctx; contactId: string } {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Blumen Müller (Köln) \\ Söhne',
    fromName: 'Blumen',
    fromEmail: 'hi@blumen.example',
    postalAddress: 'Straße 1\n50667 Köln',
  });
  const co = createCompany(ctx, { name: 'Zażółć Gęślą Sp. z o.o.', country: 'Poland' });
  const c = createContact(ctx, { firstName: 'Łukasz', email: 'l@x.example', companyId: co.id });
  return { ctx, contactId: c.id };
}

describe('documents as PDF', () => {
  it('shows an invoice as on the screen, with payments and credits', () => {
    const { ctx, contactId } = setup();
    const draft = createInvoice(ctx, {
      contactId,
      currency: 'EUR',
      notes: 'IBAN (test) \\ thanks',
      lines: [
        {
          name: 'Rosen “rot”',
          description: 'Très joli',
          quantity: 3,
          unitPrice: 12.5,
          taxPercent: 19,
        },
        { name: 'Karte', quantity: 1, unitPrice: 2, discountPercent: 50 },
      ],
    });
    expect(pagesOf(invoicePdf(ctx, draft.id).bytes)[0]).toContain('Status: draft');
    const inv = issueInvoice(ctx, draft.id);
    recordPayment(ctx, inv.id, { amount: 10, method: 'cash' });
    const note = createCreditNote(ctx, inv.id, { amount: 5, reason: 'Late' });
    const file = invoicePdf(ctx, inv.id);
    keep('invoice.pdf', file.bytes);
    expect(file.name).toBe('INV-1001.pdf');
    expect(file.bytes.subarray(0, 8).toString()).toBe('%PDF-1.4');
    const [page = ''] = pagesOf(file.bytes);
    for (const s of ['Müller (Köln) \\ Söhne', '50667 Köln', 'INV-1001', 'IBAN (test) \\ thanks']) {
      expect(page).toContain(s);
    }
    // 37.50 + 1.00 net, 7.13 tax, less 10 paid and 5 credited.
    for (const s of ['12.50', '45.63', '-\u008010.00', '-\u00805.00', '30.63', '50%', '19%']) {
      expect(page).toContain(s);
    }
    const credit = creditNotePdf(ctx, note.id);
    keep('credit.pdf', credit.bytes);
    const text = pagesOf(credit.bytes)[0] ?? '';
    expect(credit.name).toBe('CN-1001.pdf');
    expect(text).toContain('For invoice: INV-1001');
    expect(text).toContain('Reason: Late');
  });

  it('carries long tables over pages and repeats the heading', () => {
    const { ctx, contactId } = setup();
    const q = createQuote(ctx, {
      title: 'Großer Auftrag',
      contactId,
      currency: 'INR',
      lines: Array.from({ length: 90 }, (_, i) => ({
        name: `Artikel ${String(i + 1)} ${'lang '.repeat(i % 30)}`.trim(),
        quantity: 1.5,
        unitPrice: 123456.78,
        taxPercent: 18,
        ...(i === 5 ? { description: 'x'.repeat(1900) } : {}),
      })),
    });
    const file = quotePdf(ctx, q.id);
    keep('quote.pdf', file.bytes);
    const pages = pagesOf(file.bytes);
    expect(pages.length).toBeGreaterThan(3);
    for (const [i, p] of pages.entries()) {
      expect(p).toContain(`page ${String(i + 1)} of ${String(pages.length)}`);
      // Nothing is drawn below the footer or outside the page.
      const ys = [...p.matchAll(/BT ([\d.-]+) ([\d.-]+) Td/g)].map((m) => [m[1], m[2]].map(Number));
      expect(ys.every(([x = 0, y = 0]) => x >= 40 && x < 560 && y >= 30 && y < 800)).toBe(true);
    }
    expect(pages[1]).toContain('Price each');
    expect(pages.join('')).toContain('Artikel 90');
    expect(pages[0]).toContain('/R 9 Tf');
  });

  it('says which characters it cannot print instead of printing wrong ones', () => {
    const { ctx } = setup();
    const lines = [{ name: 'ফুল', quantity: 1, unitPrice: 1 }];
    const inv = createInvoice(ctx, { lines });
    withoutMac(() => {
      expect(() => invoicePdf(ctx, inv.id)).toThrow(/can't show "ফু?.*" in line 1/);
    });
    expect(() => printable('花束', 'the title')).toThrow('"花束" in the title');
    const noSettings = makeCtx();
    const other = createInvoice(noSettings, { lines: [{ name: 'A', quantity: 1, unitPrice: 1 }] });
    expect(() => invoicePdf(noSettings, other.id)).toThrow('business details');
  });

  it('measures, wraps and cleans text', () => {
    // A letter with a separate accent mark becomes one letter; unseen marks go.
    expect(printable('e\u0301\u200b a\u2011b\tc\r\nț', 'x')).toBe('é a-b c\nţ');
    expect(textWidth('AB', 10)).toBeCloseTo(13.34);
    expect(textWidth('Ż', 10, true)).toBeCloseTo(6.11);
    expect(wrapText('one two  three', 30, 10)).toEqual(['one', 'two', 'three']);
    expect(wrapText('iiiiiiiiii ok', 11, 10)).toEqual(['iiii', 'iiii', 'ii', 'ok']);
    expect(wrapText('a\n\nb', 50, 10)).toEqual(['a', '', 'b']);
    expect(() => {
      new PdfWriter().text('x', 0, 0, { size: 9 });
    }).toThrow('add a page');
  });

  it('draws every letter it claims to have', () => {
    const pdf = new PdfWriter();
    pdf.addPage();
    const all =
      'ĀāĂăĄąĆćČčĎďĐđĒēĖėĘęĚěĞğĢģĪīĮįİıĶķ ĹĺĻļĽľŁłŃńŅņŇňŌōŐőŔŕŖŗŘřŚśŞşȘș ŢţŤťŪūŮůŰűŲųŹźŻż € £ ¥ ₹1,234.50 Æ æ ß Ø ø Œ œ Š š Ž ž Ÿ ÿ – — “ ” ‘ ’ „ … ™ © ® ½';
    wrapText(printable(all, 'x'), 480, 20).forEach((l, i) => {
      pdf.text(l, 40, 60 + i * 30, { size: 20 });
      pdf.text(l, 40, 300 + i * 30, { size: 20, bold: true });
      pdf.line(40, 40 + textWidth(l, 20), 64 + i * 30);
      pdf.line(40, 40 + textWidth(l, 20, true), 304 + i * 30);
    });
    const bytes = pdf.finish('Letters ₹');
    keep('letters.pdf', bytes);
    expect(bytes.toString('latin1')).toContain('/Zdotaccent');
    expect(bytes.toString('latin1')).toMatch(/startxref\n\d+\n%%EOF\n$/);
  });
});

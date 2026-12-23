import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { quotePdf } from '../src/revenue/documentPdf.js';
import { createQuote } from '../src/revenue/quotes.js';
import { addKnowledgeDocument, searchFiles } from '../src/service/knowledgeFiles.js';
import {
  macPdfReader,
  readExcel,
  readPdf,
  readWord,
  type PdfReader,
} from '../src/service/readDocuments.js';
import { saveSettings } from '../src/settings/settings.js';
import { zip } from './batch2Start.zip.js';
import { makeCtx, tempDir } from './helpers.js';

const word = (body: string) => ({
  'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`,
});
const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const excel = (sheet: string, extra: Record<string, string> = {}) => ({
  'xl/workbook.xml':
    '<workbook><sheets><sheet name="Prices &amp; care" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
  ...extra,
});
const noPdf: PdfReader = () => Promise.reject(new Error('not used'));
const b64 = (b: Buffer) => b.toString('base64');

describe('Word files', () => {
  it('gives paragraphs, line breaks, tabs and table rows', () => {
    const cell = (t: string) => `<w:tc>${p(t)}</w:tc>`;
    const file = zip(
      word(
        `${p('Refunds &amp; returns &#8364;5 &#x1F33C;')}<w:p><w:r><w:t>One</w:t><w:tab/><w:t>two</w:t><w:br/><w:t>three</w:t></w:r></w:p><w:p/>` +
          `<w:tbl><w:tr>${cell('Roses')}${cell('£3')}</w:tr></w:tbl><w:instrText>HIDDEN</w:instrText>`,
      ),
    );
    expect(readWord(file).filter((l) => l !== '')).toEqual([
      'Refunds & returns €5 🌼',
      'One two',
      'three',
      'Roses | £3',
    ]);
    expect(readWord(zip(word(p('Plain')), { store: true }))).toEqual(['Plain']);
  });

  it('refuses tricks and damaged files with a plain reason', () => {
    expect(() => readWord(Buffer.from('not a zip at all, really not'))).toThrow('damaged');
    expect(() => readWord(zip({ 'other.xml': '<a/>' }))).toThrow('not a Word file');
    expect(() => readWord(zip(word(p('x')), { flags: 1 }))).toThrow('locked with a password');
    const bomb = { 'word/document.xml': 'a'.repeat(41 * 1024 * 1024) };
    expect(() => readWord(zip(bomb))).toThrow('too large once it is unpacked');
    expect(() =>
      readWord(zip({ 'word/document.xml': '<!DOCTYPE x [<!ENTITY a "b">]><w:t>&a;</w:t>' })),
    ).toThrow('does not open');
    const odd = zip(word(p('x')));
    odd.writeUInt16LE(99, odd.lastIndexOf(Buffer.from('PK\x01\x02', 'latin1')) + 10);
    expect(() => readWord(odd)).toThrow('damaged');
    const broken = zip(word(p('hello there')));
    broken.fill(0xff, 30 + 'word/document.xml'.length, 30 + 'word/document.xml'.length + 20);
    expect(() => readWord(broken)).toThrow('damaged');
    const cut = zip(word(p('x')));
    cut.writeUInt32LE(5, cut.length - 6);
    expect(() => readWord(cut)).toThrow('damaged');
  });
});

describe('Excel files', () => {
  it('gives rows with shared text, dates, answers and gaps', () => {
    const file = zip(
      excel(
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>When</t></is></c></row>
         <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>1+2</f><v>3</v></c><c r="C2" s="1"><v>46000</v></c><c r="D2" t="b"><v>1</v></c><c r="E2" t="b"><v>0</v></c><c r="F2" s="2"><v>46000.5</v></c></row>
         <row r="3"/><row r="4"><c r="A4"/></row><row><c><v>9</v></c><c s="0"><v>8</v></c></row>`,
        {
          'xl/sharedStrings.xml':
            '<sst><si><t>Name</t></si><si><r><t>Red </t></r><r><t>roses</t></r></si></sst>',
          'xl/styles.xml':
            '<styleSheet><numFmts><numFmt numFmtId="200" formatCode="[Red]yyyy\\-mm&quot;day&quot;"/><numFmt numFmtId="201" formatCode="&quot;day&quot; 0"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="200"/></cellXfs></styleSheet>',
        },
      ),
    );
    expect(readExcel(file)).toEqual([
      {
        name: 'Prices & care',
        rows: [
          ['Name', '', 'When'],
          ['Red roses', '3', '2025-12-09', 'yes', 'no', '2025-12-09'],
          ['9', '8'],
        ],
      },
    ]);
  });

  it('refuses what is not a workbook, or far too long', () => {
    expect(() => readExcel(zip(word(p('x'))))).toThrow('not an Excel file');
    expect(() => readExcel(zip(excel('<row></row>'.repeat(20_001))))).toThrow(
      'at most 20,000 rows',
    );
    const missing = excel('');
    delete (missing as Record<string, string>)['xl/worksheets/sheet1.xml'];
    expect(
      readExcel(
        zip({
          ...missing,
          'xl/_rels/workbook.xml.rels': '<R><Relationship Id="rId1" Target="/xl/none.xml"/></R>',
        }),
      )[0]?.rows,
    ).toEqual([]);
  });
});

describe('PDF files', () => {
  const pdf = Buffer.from('%PDF-1.4 ...');
  const gives = (got: Awaited<ReturnType<PdfReader>>) => readPdf(pdf, () => Promise.resolve(got));

  it('says plainly what is in the way', async () => {
    await expect(readPdf(Buffer.from('hello'), noPdf)).rejects.toThrow('not a PDF');
    await expect(gives({ problem: 'locked' })).rejects.toThrow('locked with a password');
    await expect(gives({ problem: 'damaged' })).rejects.toThrow('damaged');
    await expect(gives({ pages: 301, text: ['x'] })).rejects.toThrow('at most 300 pages');
    await expect(gives({ pages: 2, text: ['', ' \n'] })).rejects.toThrow('is a scan');
    expect(await gives({ pages: 2, text: ['One\ntwo', 'Three'] })).toEqual(['One', 'two', 'Three']);
  });

  it('needs a Mac, stops at the time limit and leaves no file behind', async () => {
    const folder = tempDir('pdf');
    expect(() => macPdfReader(folder, { platform: 'linux' })(pdf)).toThrow('on a Mac');
    const slow = macPdfReader(folder, { platform: 'darwin', program: '/bin/sleep', timeoutMs: 50 });
    await expect(slow(pdf)).rejects.toThrow('too long to read, or is damaged');
    const silent = macPdfReader(folder, { platform: 'darwin', program: '/usr/bin/true' });
    await expect(silent(pdf)).rejects.toThrow('too long to read, or is damaged');
    expect(readdirSync(folder)).toEqual([]);
  });

  it.runIf(process.platform === 'darwin')(
    'reads a real PDF, and a broken one, with PDFKit',
    async () => {
      const folder = tempDir('pdf');
      const ctx = makeCtx();
      saveSettings(ctx, {
        businessName: 'Bloom',
        fromName: 'Bloom',
        fromEmail: 'hi@bloom.example',
        postalAddress: '1 Market St',
      });
      const q = createQuote(ctx, {
        title: 'Garden plan',
        lines: [{ name: 'Forty tulips', unitPrice: 12, quantity: 2 }],
      });
      const lines = await readPdf(Buffer.from(quotePdf(ctx, q.id).bytes), macPdfReader(folder));
      expect(lines.join(' ')).toContain('Forty tulips');
      await expect(readPdf(pdf, macPdfReader(folder))).rejects.toThrow('This PDF is damaged');
      expect(readdirSync(folder)).toEqual([]);
    },
    60_000,
  );
});

describe('adding them for the AI', () => {
  it('finds answers in Word, Excel and PDF files', async () => {
    const ctx = makeCtx();
    const audience = 'team' as const;
    const read: PdfReader = () =>
      Promise.resolve({ pages: 1, text: ['Parking is behind the shop.'] });
    const added = await addKnowledgeDocument(
      ctx,
      {
        name: 'Returns.docx',
        data: b64(zip(word(p('Vases can be returned for 30 days.')))),
        audience,
      },
      noPdf,
    );
    expect(added).toMatchObject({ name: 'Returns.docx' });
    const sheet =
      '<row><c t="inlineStr"><is><t>Flower</t></is></c><c t="inlineStr"><is><t>Price</t></is></c></row><row><c t="inlineStr"><is><t>Orchid</t></is></c><c><v>19</v></c></row>';
    await addKnowledgeDocument(
      ctx,
      { name: 'Prices.XLSX', data: b64(zip(excel(sheet))), audience },
      noPdf,
    );
    await addKnowledgeDocument(
      ctx,
      { name: 'Visit.pdf', data: b64(Buffer.from('%PDF-1.4')), audience },
      read,
    );
    expect(searchFiles(ctx, 'returned vases', 'team', 1)[0]?.file).toBe('Returns.docx');
    expect(searchFiles(ctx, 'orchid', 'team', 1)[0]?.text).toContain('Price: 19');
    expect(searchFiles(ctx, 'parking', 'team', 1)[0]?.file).toBe('Visit.pdf');
    const add = (name: string, data = 'AAAA') =>
      addKnowledgeDocument(ctx, { name, data, audience }, noPdf);
    await expect(add('Old.doc')).rejects.toThrow('save it as .docx');
    await expect(add('Old.xls')).rejects.toThrow('save it as .xlsx');
    await expect(add('photo.png')).rejects.toThrow('SAM can read');
    await expect(add('a.docx', '***')).rejects.toThrow('not base64');
    await expect(add('empty.docx', b64(zip(word(''))))).rejects.toThrow('no text');
  });
});

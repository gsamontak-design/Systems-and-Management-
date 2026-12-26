import { describe, expect, it } from 'vitest';
import {
  addBankFile,
  bankHistory,
  bankProposals,
  createCompany,
  createContact,
  createInvoice,
  eraseContact,
  exportContactData,
  getInvoice,
  issueInvoice,
  listPayments,
  listTasks,
  recordBankLine,
  recordBankLines,
  recordPayment,
  removeBankFile,
  setBankLineAside,
  undoBankLine,
  type BankLayout,
  type Ctx,
} from '../src/index.js';
import { bankAmount, bankTable, bankText, readBankFile } from '../src/revenue/bankFile.js';
import { readXml, textAt } from '../src/util/xml.js';
import { makeCtx } from './helpers.js';

const b64 = (t: string) => Buffer.from(t).toString('base64');
interface Entry {
  amount: string;
  payer?: string;
  text?: string;
  ref?: string;
  day?: string;
  kind?: string;
  status?: string;
  more?: string;
  details?: string;
}
const entry = (e: Entry) =>
  `<ns:Ntry><ns:Amt Ccy="EUR">${e.amount}</ns:Amt><ns:CdtDbtInd>${e.kind ?? 'CRDT'}</ns:CdtDbtInd>${e.more ?? ''}` +
  `<ns:Sts>${e.status ?? 'BOOK'}</ns:Sts><ns:BookgDt><ns:Dt>${e.day ?? '2026-12-01'}</ns:Dt></ns:BookgDt><ns:AcctSvcrRef>${e.ref ?? ''}</ns:AcctSvcrRef>` +
  `<ns:NtryDtls>${e.details ?? `<ns:TxDtls><ns:RltdPties><ns:Dbtr><ns:Nm>${e.payer ?? ''}</ns:Nm></ns:Dbtr></ns:RltdPties><ns:RmtInf><ns:Ustrd>${e.text ?? ''}</ns:Ustrd></ns:RmtInf></ns:TxDtls>`}</ns:NtryDtls></ns:Ntry>`;
const camt = (...entries: Entry[]) =>
  `<?xml version="1.0"?>\n<!-- bank --><ns:Document xmlns:ns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><ns:BkToCstmrStmt><ns:Stmt><ns:Acct><ns:Id><ns:IBAN>DE89370400440532013000</ns:IBAN></ns:Id></ns:Acct>${entries.map(entry).join('')}</ns:Stmt></ns:BkToCstmrStmt></ns:Document>`;
const add = (ctx: Ctx, text: string, layout?: unknown) =>
  addBankFile(ctx, null, { name: 'bank', data: b64(text), ...(layout === undefined ? {} : { layout }) }); // prettier-ignore

function shop() {
  const ctx = makeCtx();
  const person = (firstName: string, lastName: string) =>
    createContact(ctx, { firstName, lastName, email: `${lastName}@mail.example`.toLowerCase() });
  const invoice = (contactId: string, unitPrice: number, currency = 'EUR') =>
    issueInvoice(
      ctx,
      createInvoice(ctx, {
        contactId,
        currency,
        lines: [{ name: 'Roses', quantity: 1, unitPrice }],
      }).id,
    );
  return { ctx, person, invoice };
}
const parts = (p: { parts: { invoiceId: string; cents: number }[] } | undefined) =>
  (p?.parts ?? []).map((x) => [x.invoiceId, x.cents]);

describe('reading bank files', () => {
  it('reads amounts only when they are clearly amounts', () => {
    const point: [string, number | null][] = [
      ['1,234.56', 123456], ['-12.00', -1200], ['12.00-', -1200], ['(3.10)', -310], ['+5', 500],
      ['€ 0.05', 5], ['EUR 7.5', 750], ['119.00000', 11900], ['1.234,56', null], ['', null],
      ['12.345', null], ['abc', null], ['1,23', null], ['−4.00', -400],
    ]; // prettier-ignore
    for (const [t, cents] of point) expect([t, bankAmount(t, '.')]).toEqual([t, cents]);
    expect(bankAmount('1.234,56', ',')).toBe(123456);
    expect(bankAmount("1'234,5", ',')).toBe(123450);
    expect(bankAmount('1 234,56', ',')).toBe(123456);
    expect(bankAmount('1,234.56', ',')).toBeNull();
  });

  it('takes money in from CAMT, takes a batch apart, and counts what it leaves out', () => {
    const tx = (cents: string, who: string) =>
      `<ns:TxDtls><ns:Amt Ccy="EUR">${cents}</ns:Amt><ns:RltdPties><ns:Dbtr><ns:Pty><ns:Nm>${who}</ns:Nm></ns:Pty></ns:Dbtr></ns:RltdPties></ns:TxDtls>`;
    const r = readBankFile(
      camt(
        { amount: '119.00', payer: 'Ann &amp; Co', text: 'INV-1001', ref: 'A1' },
        { amount: '30.00', details: tx('10.00', 'Bo') + tx('20.00', 'Cy') },
        { amount: '30.00', details: tx('10.00', 'Bo') + tx('19.00', 'Cy') },
        { amount: '5.00', kind: 'DBIT' },
        { amount: '5.00', more: '<ns:RvslInd>true</ns:RvslInd>' },
        { amount: '5.00', status: 'PDNG' },
        { amount: 'x' },
      ),
    );
    expect(r?.lines.map((l) => [l.payer, l.cents])).toEqual([
      ['Ann & Co', 11900],
      ['Bo', 1000],
      ['Cy', 2000],
      ['Bo, Cy', 3000],
    ]);
    expect(r?.lines[0]).toMatchObject({ bookedOn: '2026-12-01', currency: 'EUR', bankRef: 'A1' });
    expect(r?.left).toEqual({ out: 2, pending: 1, unread: 1 });
    expect(() => readBankFile('<Document><Other/></Document>')).toThrow('CAMT.053');
  });

  it('never opens anything an XML file points to, and refuses broken ones', () => {
    const evil = '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>';
    expect(() => readXml(evil)).toThrow('keep you safe');
    expect(() => readBankFile(`<OFX>${evil}`)).toThrow('keep you safe');
    for (const broken of ['<a><b></a>', '<a>', '', '<a', '</a>', '<a>'.repeat(120)]) {
      expect(() => readXml(broken)).toThrow('broken');
    }
    const n = readXml('<a k="1&lt;"><b><![CDATA[<x>]]>&#65;&#x42;&nope;</b><c/></a>');
    expect(textAt(n, 'b')).toBe('<x>AB&nope;');
    expect(n.attributes).toEqual({ k: '1<' });
    expect(textAt(n, 'zz')).toBe('');
  });

  it('reads old and new OFX', () => {
    const old =
      'OFXHEADER:100\nDATA:OFXSGML\n\n<OFX><STMTRS><CURDEF>GBP<BANKACCTFROM><ACCTID>123</BANKACCTFROM><BANKTRANLIST>\n' +
      '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261201120000[0:GMT]<TRNAMT>12.50<FITID>f1<NAME>A &amp; B<MEMO>INV-1001\n</STMTTRN>' +
      '<STMTTRN><DTPOSTED>20261201<TRNAMT>-3.00<FITID>f2</STMTTRN><STMTTRN><DTPOSTED>bad<TRNAMT>3<FITID>f3</STMTTRN></BANKTRANLIST></STMTRS></OFX>';
    const r = readBankFile(old);
    expect(r?.lines).toEqual([
      { account: '123', bookedOn: '2026-12-01', cents: 1250, currency: 'GBP', payer: 'A & B', reference: 'INV-1001', bankRef: 'f1' },
    ]); // prettier-ignore
    expect(r?.left).toEqual({ out: 1, pending: 0, unread: 1 });
    const xml = '<?xml version="1.0"?><?OFX OFXHEADER="200"?><OFX><STMTRS><CURDEF>EUR</CURDEF><STMTTRN><DTPOSTED>20261202</DTPOSTED><TRNAMT>7,25</TRNAMT><NAME>Bo</NAME></STMTTRN></STMTRS></OFX>'; // prettier-ignore
    expect(readBankFile(xml)?.lines[0]).toMatchObject({ cents: 725, payer: 'Bo' });
  });

  it('finds the table in a CSV and old letters in any file', () => {
    expect(bankText(Buffer.from([0x4d, 0xfc]))).toBe('Mü');
    const t = bankTable('My bank;\nFrom 1.12.\n\nDate;Name;Text;Amount\n1.12.2026;A;"x;y";1,00\n');
    expect(t).toEqual([
      ['Date', 'Name', 'Text', 'Amount'],
      ['1.12.2026', 'A', 'x;y', '1,00'],
    ]);
    expect(() => bankTable('hello')).toThrow('can’t find a table');
  });
});

describe('matching', () => {
  it('is sure with a number or a name that fits, and asks about the rest', () => {
    const { ctx, person, invoice } = shop();
    const [ann, bo, cy] = [person('Ann', 'Lee'), person('Bo', 'Ek'), person('Cy', 'Å')];
    const a1 = invoice(ann.id, 100);
    const a2 = invoice(ann.id, 50);
    const b1 = invoice(bo.id, 70);
    const c1 = invoice(cy.id, 33);
    const c2 = invoice(cy.id, 33);
    const inv = (i: { number: number }) => `INV-${String(i.number)}`;
    add(
      ctx,
      camt(
        { amount: '150.00', payer: 'whoever', text: `${inv(a1)} ${inv(a2)}` },
        { amount: '70.00', payer: 'EK, BO' },
        { amount: '33.00', payer: 'Cy A' },
        { amount: '12.00', payer: 'Nobody' },
        { amount: '9.99', payer: 'STRIPE PAYMENTS' },
        { amount: '5.00', payer: 'Bo Ek', text: inv(b1) },
      ),
    );
    const [both, name, twin, none, stripe, late] = bankProposals(ctx);
    expect(both).toMatchObject({ sure: true, over: 0 });
    expect(parts(both)).toEqual([[a1.id, 10000], [a2.id, 5000]]); // prettier-ignore
    expect(name).toMatchObject({ sure: true, why: 'The name and the amount fit.' });
    expect(twin).toMatchObject({ sure: false });
    expect(parts(twin)).toEqual([[c1.id, 3300]]);
    expect(none).toMatchObject({ parts: [], why: 'SAM found no invoice for this.' });
    expect(stripe?.why).toContain('Stripe');
    // The invoice is already promised to the clear payment.
    expect(late).toMatchObject({ sure: false, parts: [] });
    expect(c2.balanceCents).toBe(3300);
  });

  it('asks about part payments, too much, other currencies, paid invoices and guesses', () => {
    const { ctx, person, invoice } = shop();
    const ann = person('Ann', 'Lee');
    const part = invoice(ann.id, 100);
    const over = invoice(ann.id, 60);
    const pounds = invoice(ann.id, 5, 'GBP');
    const paid = invoice(ann.id, 8);
    const hand = invoice(ann.id, 20);
    recordPayment(ctx, paid.id, { amount: 8, method: 'cash', paidAt: '2026-10-01T00:00:00.000Z' });
    recordPayment(ctx, hand.id, { amount: 6, method: 'bank_transfer' });
    const n = (i: { number: number }) => `INV-${String(i.number)}`;
    add(
      ctx,
      camt(
        { amount: '40.00', text: n(part) },
        { amount: '61.50', text: n(over) },
        { amount: '5.00', text: n(pounds) },
        { amount: '8.00', text: n(paid) },
        { amount: '6.00', text: n(hand) },
        { amount: '14.00', text: `${n(hand)} ${n(paid)}` },
      ),
    );
    const got = bankProposals(ctx);
    expect(got.every((p) => !p.sure)).toBe(true);
    expect(got.map((p) => p.why)).toEqual([
      expect.stringContaining('part payment: €60.00'),
      expect.stringContaining('€1.50 more'),
      expect.stringContaining('in GBP, not EUR'),
      expect.stringContaining('nothing is left to pay'),
      expect.stringContaining(`already recorded on ${n(hand)}`),
      expect.stringContaining('Some of the invoices'),
    ]);
    expect(got[1]?.over).toBe(150);
  });

  it('knows a company, everything owed at once, and an amount without a name', () => {
    const { ctx, person, invoice } = shop();
    const co = createCompany(ctx, { name: 'Acme Gärten GmbH' });
    const work = createContact(ctx, { email: 'w@acme.example', companyId: co.id });
    const a = invoice(work.id, 10);
    const b = invoice(work.id, 15);
    const z = invoice(person('Zo', 'Zed').id, 77);
    add(ctx, camt({ amount: '25.00', payer: 'ACME GARTEN' }, { amount: '77.00', payer: '' }, { amount: '1.00', payer: 'Acme Gärten' })); // prettier-ignore
    const [all, amount, off] = bankProposals(ctx);
    expect(parts(all)).toEqual([[a.id, 1000], [b.id, 1500]]); // prettier-ignore
    expect(all?.sure).toBe(false);
    expect(all?.why).toContain('everything');
    expect(parts(amount)).toEqual([[z.id, 7700]]);
    expect(amount?.sure).toBe(false);
    expect(off?.parts).toEqual([]);
  });

  it('asks when the same money may be recorded by hand already', () => {
    const { ctx, person, invoice } = shop();
    const ann = person('Ann', 'Lee');
    recordPayment(ctx, invoice(ann.id, 45).id, { amount: 45, method: 'bank_transfer' });
    invoice(ann.id, 45);
    add(ctx, camt({ amount: '45.00', payer: 'Ann Lee' }));
    expect(bankProposals(ctx)[0]).toMatchObject({ sure: false, parts: [] });
  });
});

describe('recording', () => {
  it('counts a line once, however often its file comes, and undoes it exactly', () => {
    const { ctx, person, invoice } = shop();
    const inv = invoice(person('Ann', 'Lee').id, 100.1);
    const line = { amount: '100.10', payer: 'Ann Lee', text: 'INV-1001', ref: 'x' };
    // The same line twice in one file is two payments.
    expect(add(ctx, camt(line, line))).toMatchObject({ added: 2, known: 0 });
    expect(add(ctx, camt(line, line))).toMatchObject({ added: 0, known: 2, fileId: null });
    const [one, two] = bankProposals(ctx);
    expect([one?.sure, two?.sure]).toEqual([true, false]);
    const give = { lineId: one?.id ?? '', parts: one?.parts ?? [] };
    expect(recordBankLines(ctx, [give, give])).toEqual({
      recorded: 1,
      over: 0,
      problems: ['This payment was already dealt with'],
    });
    expect(getInvoice(ctx, inv.id)).toMatchObject({ status: 'paid', paidCents: 10010 });
    expect(listPayments(ctx, inv.id)[0]).toMatchObject({
      amountCents: 10010,
      method: 'bank_transfer',
      paidAt: '2026-12-01T12:00:00.000Z',
    });
    expect(bankHistory(ctx).done[0]?.parts).toEqual([
      { invoiceId: inv.id, label: 'INV-1001', cents: 10010 },
    ]);
    const file = bankHistory(ctx).files[0];
    expect(file).toMatchObject({ lines: 2, recorded: 1 });
    expect(() => {
      removeBankFile(ctx, file?.id ?? '');
    }).toThrow('Undo those first');

    undoBankLine(ctx, give.lineId);
    expect(getInvoice(ctx, inv.id)).toMatchObject({ status: 'open', paidCents: 0, paidAt: null });
    expect(listPayments(ctx, inv.id)).toEqual([]);
    expect(() => {
      undoBankLine(ctx, give.lineId);
    }).toThrow('nothing to undo');
    expect(recordBankLines(ctx, [give]).recorded).toBe(1);
    undoBankLine(ctx, give.lineId);
    removeBankFile(ctx, file?.id ?? '');
    expect(bankProposals(ctx)).toEqual([]);
    expect(() => {
      removeBankFile(ctx, 'x');
    }).toThrow('not found');
  });

  it('divides one payment, keeps the rest in sight, and refuses wrong divisions', () => {
    const { ctx, person, invoice } = shop();
    const ann = person('Ann', 'Lee');
    const [a, b] = [invoice(ann.id, 10), invoice(ann.id, 20)];
    const gbp = invoice(ann.id, 20, 'GBP');
    add(ctx, camt({ amount: '35.00', payer: 'Ann Lee', day: '2026-12-03' }));
    const id = bankProposals(ctx)[0]?.id ?? '';
    const no = (p: { invoiceId: string; cents: number }[]) => () => recordBankLine(ctx, id, p);
    expect(no([])).toThrow('Choose an invoice');
    expect(no([{ invoiceId: a.id, cents: -5 }])).toThrow('above zero');
    expect(no([{ invoiceId: a.id, cents: 1.5 }])).toThrow('above zero');
    expect(no([{ invoiceId: a.id, cents: 500 }, { invoiceId: a.id, cents: 500 }])).toThrow('once'); // prettier-ignore
    expect(no([{ invoiceId: a.id, cents: 3501 }])).toThrow('Only €35.00');
    expect(no([{ invoiceId: gbp.id, cents: 500 }])).toThrow('is in GBP');
    // The second part is too much, so the first is not kept either.
    expect(no([{ invoiceId: a.id, cents: 1000 }, { invoiceId: b.id, cents: 2001 }])).toThrow('still owed'); // prettier-ignore
    expect(getInvoice(ctx, a.id).paidCents).toBe(0);
    const good = [{ invoiceId: a.id, cents: 1000 }, { invoiceId: b.id, cents: 2000 }]; // prettier-ignore
    expect(recordBankLine(ctx, id, good)).toEqual({ payments: 2, over: 500 });
    // Booked today, so the time is not in the future.
    expect(listPayments(ctx, a.id)[0]?.paidAt).toBe('2026-12-03T00:00:00.000Z');
    expect(listTasks(ctx, {}).items[0]?.title).toBe('€5.00 too much was paid with INV-1001');
  });

  it('sets a line aside and brings it back', () => {
    const { ctx } = shop();
    add(ctx, camt({ amount: '1.00', payer: 'Tax office' }));
    const id = bankProposals(ctx)[0]?.id ?? '';
    setBankLineAside(ctx, id);
    expect(bankProposals(ctx)).toEqual([]);
    expect(() => {
      setBankLineAside(ctx, id);
    }).toThrow('already dealt with');
    undoBankLine(ctx, id);
    expect(bankProposals(ctx)).toHaveLength(1);
    expect(() => {
      setBankLineAside(ctx, 'x');
    }).toThrow('not found');
  });

  it('asks for the columns of a CSV once, and forgets a wrong answer', () => {
    const { ctx } = shop();
    const csv = 'Date,Who,Text,Sum,Kind\n12/01/2026,Ann,INV-1,"1,200.00",C\n12/02/2026,Shop,x,5.00,D\n12/02/2026,Bo,,,\n'; // prettier-ignore
    expect(add(ctx, csv)).toMatchObject({
      needsLayout: { columns: ['Date', 'Who', 'Text', 'Sum', 'Kind'], layout: null },
    });
    const layout: BankLayout = {
      date: 0, order: 'mdy', amount: 3, decimal: '.', payer: 1, reference: 2,
      direction: 4, inWord: 'c', currencyColumn: null, currency: 'USD',
    }; // prettier-ignore
    expect(() => add(ctx, csv, { ...layout, inWord: '' })).toThrow('which word means money in');
    expect(() => add(ctx, csv, { ...layout, date: 1 })).toThrow('can’t read a single line');
    expect(add(ctx, csv, layout)).toMatchObject({ added: 1, left: { out: 2, unread: 0 } });
    expect(bankProposals(ctx)[0]).toMatchObject({ cents: 120000, bookedOn: '2026-12-01' });
    // Known now.
    expect(add(ctx, csv)).toMatchObject({ added: 0, known: 1 });
    const again = addBankFile(ctx, null, { name: 'b', data: b64(csv), askAgain: true });
    expect(again).toMatchObject({ needsLayout: { layout: { currency: 'USD' } } });
    expect(() => add(ctx, '')).toThrow('empty');
    expect(() =>
      addBankFile(ctx, null, { name: 'b', data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') }),
    ).toThrow('too big'); // prettier-ignore
  });

  it('gives a person their lines, and forgets their name when they are erased', () => {
    const { ctx, person, invoice } = shop();
    const ann = person('Ann', 'Lee');
    invoice(ann.id, 10);
    add(ctx, camt({ amount: '10.00', payer: 'ANN LEE', text: 'INV-1001' }, { amount: '3.00', payer: 'Lee Ann' })); // prettier-ignore
    const [p] = bankProposals(ctx);
    recordBankLine(ctx, p?.id ?? '', p?.parts ?? []);
    expect(exportContactData(ctx, ann.id).bankLines).toHaveLength(1);
    eraseContact(ctx, ann.id, 'lee@mail.example');
    expect(ctx.db.prepare('SELECT DISTINCT payer FROM bank_lines').pluck().all()).toEqual([
      '(erased)',
    ]);
  });
});

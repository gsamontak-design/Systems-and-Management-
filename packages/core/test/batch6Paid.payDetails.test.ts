import { describe, expect, it } from 'vitest';
import {
  changePayDetails,
  createContact,
  createInvoice,
  createUser,
  getPayDetails,
  invoicePdf,
  issueInvoice,
  listAudit,
  listNotifications,
  outdatedInvoices,
  payWays,
  portalInvoices,
  recordPayment,
  saveEInvoiceSeller,
  saveSettings,
  sendInvoice,
  sepaCode,
  storePayDetails,
  tellCustomersOfPayChange,
  tellTeamOfPayChange,
  type Ctx,
  type PayDetailsInput,
} from '../src/index.js';
import { inflateSync } from 'node:zlib';
import { qr } from '../src/util/qr.js';
import { makeCtx } from './helpers.js';

const IBAN = 'DE89370400440532013000';
const eur = { currency: 'eur', holder: 'Bloom GmbH', iban: 'de89 3704 0044 0532 0130 00' };
const all: PayDetailsInput = {
  banks: [eur, { currency: 'GBP', holder: 'Bloom', accountNumber: '12345678', branchCode: '20-00-00' }],
  upi: { id: 'bloom@okbank', name: 'Bloom & Co' },
  paypal: 'https://www.paypal.me/bloomflowers',
}; // prettier-ignore

function business() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
  });
  return ctx;
}
function open(ctx: Ctx, currency: string, unitPrice: number) {
  const c = createContact(ctx, { email: `${ctx.newId()}@mail.example`, firstName: 'Ann' });
  return issueInvoice(
    ctx,
    createInvoice(ctx, {
      contactId: c.id,
      currency,
      lines: [{ name: 'Roses', quantity: 1, unitPrice }],
    }).id,
  );
}
function mails(fail: (to: string) => boolean = () => false) {
  const sent: { to: string; subject: string; text: string }[] = [];
  const send = (m: { to: string; subject: string; text: string }) => {
    if (fail(m.to)) return Promise.reject(new Error('mailbox full'));
    sent.push(m);
    return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
  };
  return { sent, transport: { send } };
}

describe('ways to pay', () => {
  it('shows only what fits the currency of an open invoice', () => {
    const ctx = business();
    storePayDetails(ctx, null, all);
    const kinds = (currency: string, price: number) =>
      payWays(ctx, open(ctx, currency, price)).map((w) => w.kind);
    expect(kinds('EUR', 12.5)).toEqual(['bank', 'paypal']);
    expect(kinds('GBP', 12.5)).toEqual(['bank', 'paypal']);
    expect(kinds('INR', 12.5)).toEqual(['upi']);
    expect(kinds('AED', 12.5)).toEqual([]);
    // PayPal has no part amounts for this one.
    expect(kinds('HUF', 12.5)).toEqual([]);
    expect(kinds('HUF', 12)).toEqual(['paypal']);

    const inv = open(ctx, 'EUR', 100);
    recordPayment(ctx, inv.id, { amount: 40.01, method: 'cash' });
    const [bank, paypal] = payWays(ctx, { ...inv, balanceCents: 5999 });
    expect(bank?.code).toBe(
      `BCD\n002\n1\nSCT\n\nBloom GmbH\n${IBAN}\nEUR59.99\n\n\nINV-${String(inv.number)}`,
    );
    expect(bank?.note).toContain('No card fee');
    expect(paypal?.url).toBe('https://paypal.me/bloomflowers/59.99EUR');
    expect(payWays(ctx, { ...inv, status: 'paid', balanceCents: 0 })).toEqual([]);
    expect(payWays(ctx, { ...inv, status: 'void' })).toEqual([]);
  });

  it('makes a bank code only where the standard allows one', () => {
    const b = { currency: 'EUR', holder: 'B', iban: IBAN, bic: null, accountNumber: null, branchCode: null, bankName: null }; // prettier-ignore
    expect(sepaCode(b, 1, 'x')).toContain('\nEUR0.01\n');
    expect(sepaCode(b, 0, 'x')).toBeNull();
    expect(sepaCode(b, 99_999_999_999, 'x')).toContain('EUR999999999.99');
    expect(sepaCode(b, 100_000_000_000, 'x')).toBeNull();
    expect(sepaCode({ ...b, currency: 'CHF' }, 5, 'x')).toBeNull();
    expect(sepaCode({ ...b, iban: null }, 5, 'x')).toBeNull();
    const swiss = { ...b, iban: 'CH9300762011623852957' };
    expect(sepaCode(swiss, 5, 'x')).toBeNull();
    expect(sepaCode({ ...swiss, bic: 'POFICHBEXXX' }, 5, 'x')).toContain('\nPOFICHBEXXX\n');
    // Not in the euro payment area.
    expect(sepaCode({ ...b, iban: 'AE070331234567890123456' }, 5, 'x')).toBeNull();
    // The longest code the standard allows still fits.
    expect(qr(sepaCode({ ...b, holder: 'é'.repeat(70) }, 5, 'INV-1') ?? '')).not.toBeNull();
  });

  it('refuses wrong details in plain words', () => {
    const ctx = business();
    const no = (patch: object) => () => storePayDetails(ctx, null, { ...all, ...patch });
    expect(no({ banks: [{ ...eur, iban: 'DE00' }] })).toThrow('The IBAN is not a right');
    expect(no({ banks: [{ ...eur, holder: 'A\nB' }] })).toThrow('The name on the account must be');
    expect(no({ banks: [{ ...eur, bic: 'X' }] })).toThrow('The BIC is 8 or 11');
    expect(no({ banks: [{ ...eur, iban: '' }] })).toThrow('Each account needs an IBAN');
    expect(no({ banks: [eur, eur] })).toThrow('You can have one account for each currency');
    expect(no({ upi: { id: 'nobank', name: 'B' } })).toThrow('The UPI ID looks like');
    expect(no({ paypal: 'evil.example/x' })).toThrow('The PayPal.me name is only');
    expect(getPayDetails(ctx).banks).toEqual([]);
  });

  it('puts them on the PDF, in the portal and in the email, before the card', async () => {
    const ctx = business();
    storePayDetails(ctx, null, all);
    const inv = open(ctx, 'EUR', 20);
    ctx.db
      .prepare('UPDATE invoices SET payment_link_url = ? WHERE id = ?')
      .run('https://pay.example/x', inv.id);
    const pdf = invoicePdf(ctx, inv.id).bytes;
    const drawn = [...pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)]
      .map((m) => inflateSync(Buffer.from(m[1] ?? '', 'latin1')).toString('latin1'))
      .join('\n')
      .replace(/<([0-9A-F]+)>/g, (_, h: string) => Buffer.from(h, 'hex').toString('latin1'));
    expect(drawn).toContain('DE89 3704 0044 0532 0130 00');
    expect(drawn).toContain('Scan this with your banking app');
    expect(drawn.match(/0 J /g)?.length).toBeGreaterThan(300);
    // Greek letters are drawn by macOS, with the same code.
    if (process.platform === 'darwin') {
      storePayDetails(ctx, null, { ...all, banks: [{ ...eur, holder: 'Άνθη' }] });
      expect(invoicePdf(ctx, inv.id).bytes.subarray(0, 5).toString()).toBe('%PDF-');
      storePayDetails(ctx, null, all);
    }
    const shown = portalInvoices(ctx, inv.contactId ?? '')[0]?.pay?.[0];
    expect(shown?.squares?.[0]).toMatch(/^1111111[01]+1111111$/);
    const { sent, transport } = mails();
    await sendInvoice(ctx, transport, inv.id);
    const text = sent[0]?.text ?? '';
    expect(text.indexOf('No card fee')).toBeGreaterThan(0);
    expect(text.indexOf('No card fee')).toBeLessThan(text.indexOf('Pay now by card'));
  });
});

describe('changing the ways to pay', () => {
  it('needs the password, is written down, and tells owners, admins and customers', async () => {
    const ctx = business();
    const person = (role: 'owner' | 'admin' | 'viewer', name: string) =>
      createUser(ctx, { name, email: `${name}@bloom.example`, role, password: 'correct horse battery' }); // prettier-ignore
    const owner = person('owner', 'olga');
    const admin = person('admin', 'adam');
    const member = person('viewer', 'mia');
    const change = (user: typeof owner, password: string, d: PayDetailsInput) =>
      changePayDetails(ctx, user, password, d);
    expect(() => change(member, 'correct horse battery', all)).toThrow();
    expect(() => change(owner, 'wrong', all)).toThrow('password is not right');
    expect(change(owner, 'correct horse battery', all)).toEqual({ changed: true });
    expect(change(owner, 'correct horse battery', all)).toEqual({ changed: false });

    const inv = open(ctx, 'EUR', 20);
    const pounds = open(ctx, 'GBP', 20);
    const { sent, transport } = mails((to) => to === 'olga@bloom.example');
    await sendInvoice(ctx, transport, inv.id);
    await sendInvoice(ctx, transport, pounds.id);
    expect(outdatedInvoices(ctx)).toEqual([]);
    ctx.advance(60_000);
    const next = { ...all, banks: [{ ...eur, iban: 'NL91ABNA0417164300' }, ...all.banks.slice(1)] };
    change(admin, 'correct horse battery', next);
    expect(listAudit(ctx, {}).items[0]?.summary).toContain('ending 3000');
    for (const [u, n] of [
      [owner, 2],
      [admin, 2],
      [member, 0],
    ] as const) {
      const heard = listNotifications(ctx, u.id).items.filter((x) => x.type === 'pay_details.changed'); // prettier-ignore
      expect(heard).toHaveLength(n);
    }
    // One mailbox fails, and the other owner still hears.
    expect(await tellTeamOfPayChange(ctx, transport, 'adam')).toBe(1);
    expect(sent.at(-1)?.text).toContain('EUR account ending 4300');

    // Only the invoice whose own account changed, and each customer once.
    expect(outdatedInvoices(ctx).map((o) => o.id)).toEqual([inv.id]);
    expect(await tellCustomersOfPayChange(ctx, transport, [])).toMatchObject({ sent: 0 });
    const ids = [inv.id, pounds.id];
    expect(await tellCustomersOfPayChange(ctx, transport, ids)).toEqual({ sent: 1, problems: [] });
    expect(sent.at(-1)?.text).toContain('NL91 ABNA 0417 1643 00');
    expect(sent.at(-1)?.text).toContain('a number you already had');
    expect(await tellCustomersOfPayChange(ctx, transport, ids)).toEqual({ sent: 0, problems: [] });
  });

  it('says which customer could not be told, and keeps them on the list', async () => {
    const ctx = business();
    storePayDetails(ctx, null, all);
    const inv = open(ctx, 'EUR', 20);
    await sendInvoice(ctx, mails().transport, inv.id);
    ctx.advance(60_000);
    storePayDetails(ctx, null, { ...all, banks: [] });
    const r = await tellCustomersOfPayChange(ctx, mails(() => true).transport, [inv.id]);
    expect(r).toMatchObject({ sent: 0, problems: [expect.stringContaining('INV-')] });
    expect(outdatedInvoices(ctx)).toHaveLength(1);
  });

  it('does not let the account be swapped through the e-invoice details', () => {
    const ctx = business();
    storePayDetails(ctx, null, all);
    const seller = { name: 'Bloom', vatId: 'DE123456789', street: 'A 1', city: 'B', postcode: '1', country: 'DE' }; // prettier-ignore
    expect(() => saveEInvoiceSeller(ctx, { ...seller, iban: 'NL91ABNA0417164300' })).toThrow(
      'Ways to pay',
    );
    expect(saveEInvoiceSeller(ctx, { ...seller, iban: IBAN }).iban).toBe(IBAN);
  });
});

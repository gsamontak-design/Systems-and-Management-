import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  addReceipt,
  audit,
  checkAccount,
  createBill,
  createCompany,
  createContact,
  createSupplier,
  createUser,
  decideMailWarning,
  doing,
  eraseContact,
  exportReceipts,
  getBill,
  judgeMail,
  listAccountChecks,
  listMailWarnings,
  listNotifications,
  listReceipts,
  payBill,
  receiptState,
  receiveEmail,
  saveSettings,
  signReceipts,
  updateBill,
  updateSupplier,
  withReceipts,
  type ChatModel,
  type Ctx,
} from '../src/index.js';
import { CHECKER_SCRIPT } from '../src/ai/receiptChecker.js';
import { openZip } from '../src/util/zip.js';
import { makeCtx } from './helpers.js';

const OLD = 'GB33BUKB20201555555555';
const NEW = 'DE89370400440532013000';
const person = (ctx: Ctx) =>
  createUser(ctx, { email: 'olga@bloom.example', name: 'Olga Reed', password: 'a long password', role: 'owner' }); // prettier-ignore

describe('the payment shield', () => {
  it('stops a bill with another bank account until somebody called the old number', () => {
    const ctx = makeCtx();
    const olga = person(ctx);
    const s = createSupplier(ctx, { name: 'Petal Farm', phone: '+44 20 7946 0000' });
    const bill = (payTo?: string) =>
      createBill(ctx, { supplierId: s.id, amount: 100, dueOn: '2026-12-10', ...(payTo === undefined ? {} : { payTo }) }); // prettier-ignore
    payBill(ctx, bill().id);
    // The first account is the one SAM knows from now on, however it is spaced.
    payBill(ctx, bill('GB33 BUKB 2020 1555 5555 55').id);
    // A fraudster who got into the mailbox changes the phone number first.
    updateSupplier(ctx, s.id, { phone: '+49 999 000' });
    const changed = bill(NEW);
    expect(changed.account).toMatchObject({ state: 'waiting', before: OLD });
    expect(() => payBill(ctx, changed.id)).toThrow('not the one you paid Petal Farm on before');
    const [check] = listAccountChecks(ctx);
    expect(check?.callNumber).toBe('+44 20 7946 0000');
    const id = check?.id ?? '';
    expect(() => checkAccount(ctx, olga, id, { right: true, spokeTo: '' })).toThrow('spoke to');
    expect(checkAccount(ctx, olga, id, { right: true, spokeTo: 'Pat' })).toMatchObject({
      state: 'trusted',
      checkedBy: 'Olga Reed',
      spokeTo: 'Pat',
    });
    payBill(ctx, changed.id);
    expect(() => checkAccount(ctx, olga, id, { right: false, spokeTo: 'Pat' })).toThrow('already');

    const fraud = updateBill(ctx, bill(OLD).id, { payTo: 'FR1420041010050500013M02606' });
    const waits = listAccountChecks(ctx).find((a) => a.state === 'waiting');
    checkAccount(ctx, olga, waits?.id ?? '', { right: false, spokeTo: 'Pat' });
    expect(() => payBill(ctx, fraud.id)).toThrow('Don’t pay this');
    expect(getBill(ctx, fraud.id).account?.state).toBe('refused');
  });

  it('asks for the number that was called when there is no supplier to look it up', () => {
    const ctx = makeCtx();
    const olga = person(ctx);
    const bill = (payTo: string) =>
      createBill(ctx, { payee: 'The landlord', amount: 1, dueOn: '2026-12-10', payTo });
    bill('12345678');
    bill('87654321');
    const id = listAccountChecks(ctx)[0]?.id ?? '';
    expect(() => checkAccount(ctx, olga, id, { right: true, spokeTo: 'Lou' })).toThrow('number');
    checkAccount(ctx, olga, id, { right: true, spokeTo: 'Lou', number: '0123456' });
    expect(() => checkAccount(ctx, olga, 'nope', { right: true, spokeTo: 'Lou' })).toThrow();
  });
});

/** A flower shop with four suppliers, three companies it sells to, and a team. */
function shop() {
  const ctx = makeCtx();
  const olga = person(ctx);
  createUser(ctx, { email: 'max@bloom.example', name: 'Max Stone', password: 'a long password', role: 'admin' }); // prettier-ignore
  saveSettings(ctx, { businessName: 'Bloom', fromName: 'Bloom', fromEmail: 'hello@bloomflowers.com', postalAddress: '1 High St', timezone: 'UTC' }); // prettier-ignore
  const petal = createSupplier(ctx, { name: 'Petal Farm', email: 'accounts@petalfarm.com' });
  createSupplier(ctx, { name: 'Greenhouse Direct', email: 'sales@greenhouse-direct.co.uk' });
  createSupplier(ctx, { name: 'Vase World', email: 'vaseworld@gmail.com', website: 'https://www.vaseworld.net' }); // prettier-ignore
  createSupplier(ctx, { name: 'Ribbon Mill', email: 'office@ribbonmill.com' });
  for (const [name, domain] of [['Millbrook Hotel', 'millbrookhotel.com'], ['Carter Law', 'carterlaw.com'], ['Oak Cafe', 'oakcafe.com']] as const) createCompany(ctx, { name, domain }); // prettier-ignore
  createContact(ctx, { firstName: 'Ann', lastName: 'Carter', email: 'ann@carterlaw.com' });
  createBill(ctx, { supplierId: petal.id, amount: 1, dueOn: '2026-12-10', payTo: OLD });
  return { ctx, olga };
}

describe('email that pretends', () => {
  // [from, subject, text, name, answerTo]
  const FRAUD: [string, string, string, string?, (string | undefined)?][] = [
    ['accounts@petalfarrn.com', 'Invoice 2231', 'Please pay today, see the attached invoice.'],
    ['accounts@petalfam.com', 'Overdue', 'Your payment is overdue.'],
    ['accounts@petalfarm.co', 'Invoice 2232', 'Kindly settle this invoice urgently.'],
    ['accounts@petal-farm.com', 'Statement', 'Attached is your statement.'],
    ['accounts@petalfarm-billing.com', 'Invoice', 'Payment is due by noon.'],
    ['sales@greenhouse-d1rect.co.uk', 'Order', 'Your order is ready, please pay the deposit.'],
    ['office@ribbonmiil.com', 'Hello', 'Can you confirm the order?'],
    ['office@ribb0nmill.com', 'Payment', 'We have not received your payment.'],
    ['ann@carterIaw.com', 'Refund', 'Please send the refund today.'],
    ['bookings@millbrookhoteI.com', 'Transfer', 'We sent too much, please transfer it back.'],
    ['accounts@petalfarm.com', 'Invoice 2233', `Please pay into IBAN ${NEW} this time.`],
    ['accounts@petalfarm.com', 'New details', 'Our bank details have changed, please update them.'],
    ['office@ribbonmill.com', 'Update', 'We no longer use our old account at the bank. Use the new one.'],
    ['someone@outlook.com', 'Change of bank', 'Please note our new bank account for all payments.'],
    ['olga.reed.ceo@gmail.com', 'Quick task', 'I am in a meeting. Buy gift cards and send the codes.', 'Olga Reed'],
    ['ceo@mail-office.net', 'Payment', 'Pay this invoice before end of day.', 'Olga Reed'],
    ['max.stone77@yahoo.com', 'Payroll', 'Please use a new account for my pay from now on.', 'Max Stone'],
    ['billing@secure-pay.net', 'Petal Farm invoice', 'Your invoice is attached, pay now.', 'Petal Farm'],
    ['info@newclient.biz', 'Urgent payment', 'Transfer the deposit today and keep this confidential.'],
    ['ar@randomfirm.com', 'Final notice', 'This invoice must be paid immediately.', 'Accounts', 'ar.desk@proton.me'],
  ]; // prettier-ignore

  it('flags at least 18 of 20 frauds, each with one sentence', () => {
    const { ctx } = shop();
    const missed = FRAUD.filter(
      ([from, subject, text, name, answerTo]) =>
        judgeMail(ctx, { from, subject, text, name: name ?? null, answerTo: answerTo ?? null }) ===
        null,
    );
    // The two that plain rules may miss.
    expect(missed.length, JSON.stringify(missed)).toBeLessThanOrEqual(2);
    expect(
      judgeMail(ctx, { from: 'accounts@petalfarrn.com', subject: 'Invoice', text: 'Pay today' }),
    ).toBe(
      'This came from petalfarrn.com, which looks like petalfarm.com but is not, and it is about money.',
    );
  });

  it('flags fewer than 1 in 100 normal emails', () => {
    const { ctx } = shop();
    const people = ['ann@carterlaw.com', 'accounts@petalfarm.com', 'sales@greenhouse-direct.co.uk', 'vaseworld@gmail.com', 'front@millbrookhotel.com', 'jo@gmail.com', 'lee@outlook.com', 'hi@oakcafe.com', 'pam@palmtree.org', 'events@citymuseum.org']; // prettier-ignore
    const said = [
      ['Flowers for Friday', 'Could you bring the bouquets before noon on Friday? It is a bit urgent.'],
      ['Invoice 1042', 'Hi, please find the invoice for November attached. Payment within 30 days.'],
      ['Re: Invoice', 'I paid the invoice today by bank transfer. Thank you!'],
      ['Question', 'Can I pay by card, or do you need my bank details?'],
      ['Wedding', 'We changed the colour to white. Is the deposit still the same?'],
      ['Running late', 'Sorry, I am in a meeting until three. Can I call you today?'],
      ['New address', 'We moved! Our new office is at 5 Mill Lane. The phone number is the same.'],
      ['Refund', 'The vase arrived broken. Could I get a refund as soon as possible?'],
      ['Order', 'Your order 20201555 was sent today and should arrive within 24 hours.'],
      ['Thanks', 'Lovely work, everyone noticed. We will order again in spring.'],
    ]; // prettier-ignore
    const wrong = people.flatMap((from) =>
      said.flatMap(([subject = '', text = '']) => {
        const why = judgeMail(ctx, { from, subject, text, name: from.split('@')[0] ?? '' });
        return why === null ? [] : [`${from} ${subject}: ${why}`];
      }),
    );
    expect(wrong).toEqual([]);
  });

  it('keeps one warning for each email, tells the team, and learns what is fine', () => {
    const { ctx, olga } = shop();
    const mail = { messageId: '<1@x>', from: 'accounts@petalfarrn.com', subject: 'Invoice', replyTo: [], text: 'Pay today', headers: {} }; // prettier-ignore
    receiveEmail(ctx, mail);
    receiveEmail(ctx, mail);
    const [w] = listMailWarnings(ctx);
    expect(listMailWarnings(ctx)).toHaveLength(1);
    expect(JSON.stringify(listNotifications(ctx, olga.id))).toContain('Be careful with an email');
    decideMailWarning(ctx, 'Olga', w?.id ?? '', 'fine');
    receiveEmail(ctx, { ...mail, messageId: '<2@x>' });
    expect(listMailWarnings(ctx)).toMatchObject([{ verdict: 'fine', decidedBy: 'Olga' }]);
  });
});

describe('AI receipts', () => {
  const model: ChatModel = {
    name: 'granite',
    chat: () => Promise.resolve({ content: 'Ann Carter and Bo Diaz are late.', toolCalls: [] }),
  };
  type Check = (file: unknown) => Promise<{ ok: boolean; says: string }>;
  // The very program that goes with an export.
  const check = (file: unknown) =>
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call
    (new Function('crypto', `${CHECKER_SCRIPT}; return check;`)(webcrypto) as Check)(file);

  async function log() {
    const { ctx, olga } = shop();
    const bo = createContact(ctx, { firstName: 'Bo', lastName: 'Diaz', email: 'bo@d.example' });
    const ann = ctx.db.prepare("SELECT id FROM contacts WHERE first_name = 'Ann'").pluck().get();
    const annId = String(ann);
    const ai = withReceipts(ctx, model);
    await doing('ask', 'Olga', () =>
      ai.chat([{ role: 'user', content: 'Who is late? ann@carterlaw.com, Bo Diaz' }]),
    );
    await ai.chat([{ role: 'user', content: `Write to ${bo.id} at Oak Cafe` }]);
    audit(
      { ...ctx, actor: { kind: 'user', id: olga.id, name: 'Olga Reed' } },
      { action: 'ai_change.applied', summary: 'Approved: a task for Ann Carter' },
    );
    audit(ctx, { action: 'note.created', summary: 'Nothing about the AI' });
    return { ctx, annId, boId: bo.id };
  }

  it('writes each answer and each decision, with the model, the sources and who', async () => {
    const { ctx } = await log();
    const lines = listReceipts(ctx);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatchObject({ job: 'ask', who: 'Olga', model: 'granite', kind: 'answer' });
    expect(lines[2]?.about.map((a) => a.name).sort()).toEqual(['Ann Carter', 'Bo Diaz']);
    expect(lines[1]?.about.map((a) => a.name)).toContain('Oak Cafe');
    expect(lines[0]).toMatchObject({ kind: 'decision', who: 'Olga Reed' });
    signReceipts(ctx, { daily: true });
    addReceipt(ctx, { kind: 'answer', about: [], said: 'later' });
    signReceipts(ctx, { daily: true });
    const state = receiptState(ctx);
    expect(state).toMatchObject({ lines: 4, brokenAt: null });
    expect(ctx.db.prepare('SELECT count(*) FROM ai_receipt_seals').pluck().get()).toBe(1);
  });

  it('shows a change, whoever made it', async () => {
    const { ctx } = await log();
    expect(() => ctx.db.prepare("UPDATE ai_receipts SET body = 'x'").run()).toThrow('only grow');
    expect(() => ctx.db.prepare('DELETE FROM ai_receipts').run()).toThrow('only grow');
    const zip = openZip(exportReceipts(ctx));
    const file = JSON.parse(zip.text('receipts.json') ?? '') as { lines: { seq: number; body: string | null }[]; seals: { signature: string }[] }; // prettier-ignore
    const good = await check(file);
    expect(good).toMatchObject({ ok: true });
    expect(good.says).toContain(receiptState(ctx).key);
    const wrong = (change: (f: typeof file) => void) => {
      const copy = structuredClone(file);
      change(copy);
      return check(copy);
    };
    expect((await wrong((f) => (f.lines[1] = { ...file.lines[0], seq: 2 } as never))).ok).toBe(
      false,
    );
    expect((await wrong((f) => f.lines.splice(1, 1))).says).toContain('taken out');
    expect(
      (await wrong((f) => { f.lines.forEach((l) => (l.body = l.body?.replace('late', 'early') ?? null)); })).says,
    ).toContain('was changed'); // prettier-ignore
    expect((await wrong((f) => (f.seals = []))).says).toContain('No line');
    expect(
      (
        await wrong((f) => {
          f.seals.forEach((s) => (s.signature = s.signature.replace(/^../, 'AA')));
        })
      ).ok,
    ).toBe(false);
    expect((await check({})).ok).toBe(false);
    ctx.db.exec('DROP TRIGGER ai_receipts_no_update');
    ctx.db.prepare("UPDATE ai_receipts SET body = '{}' WHERE seq = 2").run();
    expect(receiptState(ctx).brokenAt).toBe(2);
  });

  it('makes a report about one customer that names nobody else', async () => {
    const { ctx, annId } = await log();
    const zip = openZip(exportReceipts(ctx, { contactId: annId }));
    const sealed = zip.text('receipts.json') ?? '';
    expect(sealed).not.toContain('Bo Diaz');
    expect(sealed).toContain('a task for Ann Carter');
    expect(await check(JSON.parse(sealed))).toMatchObject({ ok: true });
    expect(zip.bytes('report.pdf')?.subarray(0, 5).toString()).toBe('%PDF-');
    expect(exportReceipts(ctx, { from: '2020-01-01', to: '2020-01-02' }).length).toBeGreaterThan(0);
  });

  it('loses the words about an erased person, and stays whole', async () => {
    const { ctx, boId } = await log();
    eraseContact(ctx, boId, 'bo@d.example');
    expect(JSON.stringify(listReceipts(ctx))).not.toContain('Bo');
    expect(receiptState(ctx).brokenAt).toBeNull();
  });
});

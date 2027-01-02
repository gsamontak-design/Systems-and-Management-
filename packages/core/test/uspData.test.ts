import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  addReceipt,
  attachFile,
  checkOpenCopy,
  clientLetter,
  clientLetterPdf,
  clientLetterVersions,
  createAiConnection,
  createAsset,
  createCompany,
  createContact,
  createContract,
  createCreditNote,
  createDeal,
  createInvoice,
  addNote,
  createQuote,
  createRecurringInvoice,
  createTicket,
  createUser,
  createWrittenContract,
  defineCustomField,
  fileLinkOpens,
  getTicket,
  handover,
  handoverPdf,
  initWorkspace,
  issueInvoice,
  keepPortalLetter,
  listNotifications,
  makeOpenCopy,
  offerOpenCopy,
  openCopyState,
  openFields,
  portalAbout,
  portalLinkContact,
  portalView,
  createPortalLink,
  receivePortalMessage,
  recordPayment,
  replyToTicket,
  saveAiAnswers,
  savePortalAbout,
  saveReachSettings,
  saveSettings,
  setAiStopped,
  setNothingLeaves,
  shareHandover,
  subscribe,
  unsubscribe,
  saveOurWay,
} from '../src/index.js';
import { makeCtx, tempDir } from './helpers.js';

const YEAR = 365 * 86_400_000;
const ROSES = [{ name: 'Roses', quantity: 1, unitPrice: 100 }];

function shop() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const user = (name: string, role: 'owner' | 'admin') =>
    createUser(ctx, { email: `${name}@x.example`, name, password: 'a long password', role });
  const owner = user('Olga', 'owner');
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann', lastName: 'Lee' });
  const paid = (contactId: string, unitPrice: number, name = 'Roses', paidAt?: string) => {
    const inv = issueInvoice(ctx, createInvoice(ctx, { contactId, lines: [{ name, quantity: 1, unitPrice }] }).id); // prettier-ignore
    recordPayment(ctx, inv.id, { amount: unitPrice, method: 'cash', ...(paidAt === undefined ? {} : { paidAt }) }); // prettier-ignore
    return inv;
  };
  return { ctx, owner, admin: () => user('Adam', 'admin'), ann, paid };
}

it('writes a letter that changes when a setting changes, and keeps each version', () => {
  const { ctx, owner } = shop();
  const text = () => clientLetter(ctx).parts.map((p) => p.text).join('\n'); // prettier-ignore
  setNothingLeaves(ctx, owner, false);
  expect(text()).toContain('The AI never answers you by itself');
  expect(text()).toContain('Nothing about you goes to an AI company');
  expect(clientLetter(ctx).version).toBe(1);
  const first = clientLetterPdf(ctx);
  expect(first.name).toBe('how-we-use-ai-1.pdf');
  ctx.advance(3 * 86_400_000);
  expect(clientLetter(ctx)).toMatchObject({ version: 1, since: '2026-12-03T00:00:00.000Z' });

  saveReachSettings(ctx, owner, { web: true, slack: true, texts: true, otherEngine: true });
  saveAiAnswers(ctx, { on: true, mode: 'auto', translate: false }, { isOwner: true });
  ctx.db.exec(
    `INSERT INTO connected_apps (id, name, url, created_at) VALUES ('a', 'Notes', 'https://n.example', 'x')`,
  );
  createAiConnection(
    { ...ctx, actor: { kind: 'user', id: owner.id, name: 'Olga' } },
    owner,
    'Claude',
  );
  // prettier-ignore
  const open = text();
  for (const s of ['in the chat on our website', 'look up facts on the web', 'Slack', 'by text', 'computers of our own', 'Notes', 'Claude']) expect(open).toContain(s); // prettier-ignore
  expect(open).not.toContain('Nothing about you goes');
  expect(clientLetterPdf(ctx).name).toBe('how-we-use-ai-2.pdf');
  expect(clientLetterPdf(ctx, 1).name).toBe('how-we-use-ai-1.pdf');
  expect(clientLetterVersions(ctx).map((v) => v.version)).toEqual([2, 1]);

  // The strict switch wins over every one of them.
  setNothingLeaves(ctx, owner, true);
  expect(text()).toContain('Nothing about you goes to an AI company');
  expect(text()).not.toContain('Claude');
  setAiStopped(ctx, true);
  expect(text()).toContain('we do not use AI at the moment');
});

it('shows a customer only what is known about them, without notes, once the owner says so', () => {
  const { ctx, owner, admin, ann } = shop();
  const bo = createContact(ctx, { email: 'bo@mail.example', firstName: 'Bo', lastName: 'Secret' });
  for (const [key, label] of [['size', 'Shoe size'], ['mood', 'How difficult']] as const) {
    defineCustomField(ctx, { objectType: 'contact', key, label, type: 'text' });
  } // prettier-ignore
  const cy = createContact(ctx, {
    firstName: 'Cy',
    email: 'cy@mail.example',
    companyId: createCompany(ctx, { name: 'Acme' }).id,
    custom: { size: '42', mood: 'very' },
  });
  addNote(ctx, { contactId: cy.id, body: 'PRIVATE NOTE' });
  const t = createTicket(ctx, { subject: 'Hi', body: 'My vase broke', contactId: cy.id });
  replyToTicket(ctx, t.id, { body: 'INTERNAL', internal: true });
  replyToTicket(ctx, t.id, { body: 'We send a new one' });
  createTicket(ctx, { subject: 'Other', body: 'Words of Bo', contactId: bo.id });
  subscribe(ctx, cy.id, { channel: 'email', basis: 'consent', source: 'a form' });
  subscribe(ctx, cy.id, { channel: 'sms', basis: 'consent', source: 'a form' });
  unsubscribe(ctx, cy.id, 'sms', 'they asked');
  for (const c of [cy, cy, bo]) {
    addReceipt(ctx, { kind: 'answer', about: [{ type: 'contact', id: c.id, name: 'x' }], said: 'AI SAID' }); // prettier-ignore
  }

  expect(portalView(ctx, cy.id).about).toBeUndefined();
  expect(() => savePortalAbout(ctx, admin(), { on: true, fields: [] })).toThrow('Only the owner');
  savePortalAbout(ctx, owner, { on: true, fields: ['size', 'gone'] });
  expect(openFields(ctx)).toEqual(expect.arrayContaining(['Email', 'Shoe size']));
  expect(openFields(ctx)).not.toContain('How difficult');
  const about = portalView(ctx, cy.id).about;
  const all = JSON.stringify(about);
  for (const s of ['42', 'Acme', 'My vase broke', 'We send a new one', 'You stopped this', 'How we use AI']) expect(all).toContain(s); // prettier-ignore
  for (const s of ['very', 'PRIVATE', 'INTERNAL', 'Bo', 'AI SAID', 'How difficult']) expect(all).not.toContain(s); // prettier-ignore
  expect(about?.ai).toHaveLength(1);
  expect(portalAbout(ctx, ann.id).consents[0]?.[1]).toContain('did not ask');

  // A page that is too big drops old messages, not the details.
  for (let i = 0; i < 60; i++)
    replyToTicket(ctx, t.id, { body: `${String(i)} ${'é'.repeat(4000)}` });
  const big = portalView(ctx, cy.id);
  expect(big.shortened).toBe(true);
  expect(big.about?.details.length).toBeGreaterThan(3);

  // What they ask for goes the way of any request, and reaches the team.
  const token = (createPortalLink(ctx, cy.id), ctx.db.prepare('SELECT token FROM portal_links').pluck().get() as string); // prettier-ignore
  expect(portalLinkContact(ctx, token)).toBe(cy.id);
  const { ticketNumber } = receivePortalMessage(
    ctx,
    { token, action: 'new', subject: 'Please correct what you know about me', text: 'Size 43' },
    { key: 'k1' },
  );
  const made = ctx.db.prepare('SELECT id FROM tickets WHERE number = ?').pluck().get(ticketNumber);
  expect(getTicket(ctx, made as string)).toMatchObject({ contactId: cy.id });
  keepPortalLetter(ctx);
  expect(clientLetterVersions(ctx)).toHaveLength(1);
});

it('makes a copy that opens without SAM, and finds what is missing in it', async () => {
  const { ctx, owner, ann, paid } = shop();
  const ws = initWorkspace(tempDir('copy'), { name: 'T' });
  const out = tempDir('copies');
  const inv = paid(ann.id, 100);
  const open = issueInvoice(ctx, createInvoice(ctx, { contactId: ann.id, lines: ROSES }).id);
  createCreditNote(ctx, open.id, { reason: 'Late' });
  const q = createQuote(ctx, { contactId: ann.id, title: 'Wedding', lines: ROSES });
  ctx.db.prepare("UPDATE quotes SET status = 'sent' WHERE id = ?").run(q.id);
  const c = createWrittenContract(ctx, { title: 'Flowers <weekly>', contactId: ann.id, sections: [{ title: 'A', body: 'B' }] }); // prettier-ignore
  ctx.db.prepare("UPDATE written_contracts SET status = 'sent' WHERE id = ?").run(c.id);
  addNote(ctx, { contactId: ann.id, body: 'Likes <b>tulips</b>' });
  createDeal(ctx, { name: 'Big party', contactId: ann.id, amount: 50 });
  const t = createTicket(ctx, { subject: 'Hi', body: 'Where is it?', contactId: ann.id });
  replyToTicket(ctx, t.id, { body: 'On its way' });
  const file = attachFile(ctx, ws, { recordType: 'ticket', recordId: t.id, name: 'my #1 50%.txt', data: 'aGk=' }); // prettier-ignore

  const made = await makeOpenCopy(ctx, ws, out);
  expect(made).toMatchObject({ papers: 5, files: 1, problems: [] });
  const read = (name: string) => readFileSync(join(made.into, name), 'utf8');
  const label = `INV-${String(inv.number)}`;
  expect(read('1 Open this first.html')).toContain('papers.html');
  expect(read('papers.html')).toMatch(new RegExp(`papers/${label}\\.pdf.*Ann Lee.*£100\\.00`));
  const person = read('customers/1.html');
  for (const s of ['Likes &lt;b&gt;tulips', 'Where is it?', 'On its way', 'Big party', `../papers/${label}.pdf`, 'my%20%231%2050%25.txt']) expect(person).toContain(s); // prettier-ignore
  expect(read('tables/invoices.csv')).toContain('100.00');
  expect(openCopyState(ctx)).toMatchObject({ due: false, last: { papers: 5 } });

  rmSync(join(made.into, 'papers', `${label}.pdf`));
  writeFileSync(join(made.into, 'papers', `INV-${String(open.number)}.pdf`), 'half');
  writeFileSync(join(made.into, 'customers.html'), '<html>');
  expect((await checkOpenCopy(made.into)).sort()).toEqual([
    'The page customers.html is not whole',
    `papers/${label}.pdf does not open`,
    `papers/INV-${String(open.number)}.pdf does not open`,
  ]);

  // A file that is gone in SAM too is said, not hidden.
  ctx.db.prepare('UPDATE files SET stored_as = ? WHERE id = ?').run('a'.repeat(32), file.id);
  ctx.advance(60_000);
  expect((await makeOpenCopy(ctx, ws, out)).problems.join()).toContain('my #1 50%.txt');
  expect(readdirSync(out)).toHaveLength(2);
  await expect(makeOpenCopy(ctx, ws, join(out, 'nowhere'))).rejects.toThrow("can't find");
  // Something in the way: nothing half done stays behind.
  ctx.advance(60_000);
  const next = `Copy of our business ${ctx.now().toISOString().slice(0, 16).replace('T', ' ').replace(':', '-')}`; // prettier-ignore
  mkdirSync(join(out, next));
  writeFileSync(join(out, next, 'x'), 'x');
  await expect(makeOpenCopy(ctx, ws, out)).rejects.toThrow('could not write the copy');
  expect(readdirSync(out).filter((f) => f.endsWith('.partial'))).toEqual([]);

  // Once a year, and only once.
  expect(offerOpenCopy(ctx)).toBe(false);
  ctx.advance(YEAR);
  expect(openCopyState(ctx).due).toBe(true);
  expect([offerOpenCopy(ctx), offerOpenCopy(ctx)]).toEqual([true, false]);
  expect(JSON.stringify(listNotifications(ctx, owner.id))).toContain('yearly copy');
});

it('answers what a buyer asks, without names until the owner wants them', () => {
  const { ctx, owner, admin, ann, paid } = shop();
  expect(handover(ctx)).toMatchObject({ years: [], biggestShare: null, customers: [] });
  const acme = createCompany(ctx, { name: 'Acme Hotels' });
  const staff = ['Kim', 'Lou'].map((firstName) => createContact(ctx, { firstName, lastName: 'Stone', companyId: acme.id })); // prettier-ignore
  for (const s of staff) paid(s.id, 300, 'Flowers for Acme Hotels');
  paid(ann.id, 200, 'Roses for Lee');
  paid(ann.id, 50, 'roses for lee', '2024-05-01T10:00:00.000Z');
  paid(ann.id, 50, 'Tulips', '2025-05-01T10:00:00.000Z');
  for (let i = 0; i < 11; i++)
    paid(createContact(ctx, { firstName: `P${String(i)}x` }).id, 1, 'Card');
  createRecurringInvoice(ctx, { name: 'Lobby flowers, Acme Hotels', contactId: staff[0]?.id ?? '', unit: 'month', lines: ROSES }); // prettier-ignore
  createContract(ctx, { name: 'Care for Ann', contactId: ann.id, startsOn: '2026-01-01', unit: 'tickets', included: 5, period: 'month' }); // prettier-ignore
  createAsset(ctx, { name: 'Van', kind: 'vehicle', purchasedOn: '2024-01-01' });
  for (const n of ['Open', 'Close', 'Bind', 'Pack', 'Drive']) saveOurWay(ctx, { name: `${n} the shop`, steps: ['Do it'] }); // prettier-ignore

  const h = handover(ctx);
  expect(h.years.map((y) => [y.year, y.cents])).toEqual([['2024', 5000], ['2025', 5000], ['2026', 81100]]); // prettier-ignore
  expect(h.customers[0]).toMatchObject({ name: 'Customer A', cents: 60000 });
  expect(h.moreCustomers).toBe(3);
  expect(h.repeat).toMatchObject([{ customer: 'Customer A', monthly: '£100.00' }]);
  expect(h.contracts).toMatchObject([{ customer: 'Customer B' }]);
  expect(JSON.stringify(h)).not.toMatch(/Acme|Ann|Lee|Kim|Lou|Stone/);
  const missing = h.checks.filter((c) => !c.ok).map((c) => c.what);
  expect(missing).toEqual(['No customer is more than a quarter of the income', 'Signed contracts']);
  expect(h.ready).toBe(78);
  expect(handover(ctx, { names: true }).customers[0]?.name).toBe('Acme Hotels');
  expect(handoverPdf(ctx).subarray(0, 5).toString()).toBe('%PDF-');

  const ws = initWorkspace(tempDir('buyer'), { name: 'T' });
  const buyer = createContact(ctx, { firstName: 'Buyer' });
  expect(() => shareHandover(ctx, ws, admin(), { contactId: buyer.id })).toThrow('Only the owner');
  const link = shareHandover(ctx, ws, owner, { contactId: buyer.id, names: true, days: 7 });
  expect(link).toMatchObject({ live: true, opens: 0, expiresAt: '2026-12-10T00:00:00.000Z' });
  expect(fileLinkOpens(ctx, link.id)).toEqual([]);
});

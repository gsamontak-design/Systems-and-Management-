import { expect, it } from 'vitest';
import type { ChatModel } from '../src/ai/model.js';
import {
  addCallNote,
  branchReport,
  bulkMailbox,
  cardFromLines,
  coachCall,
  createBookingPage,
  createContact,
  createDeal,
  createFieldJob,
  createInvoice,
  createPipeline,
  getBookingPage,
  issueInvoice,
  listBranches,
  moveDeal,
  recordPayment,
  saveBranch,
  saveSettings,
  saveSmsAccount,
  saveUsTextFacts,
  setBranch,
  branchOf,
  suppressionReason,
  takePostmarkRefusals,
  updateFieldJob,
  usTextAnswers,
  usTextState,
  usContacts,
  wonAndLostCalls,
  finishFieldJob,
  createUser,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function business() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  return ctx;
}

it('gives visits, bookings and money to the place they belong to', () => {
  const ctx = business();
  const ann = createUser(ctx, {
    email: 'a@x.com',
    name: 'Ann',
    role: 'admin',
    password: 'correct horse battery',
  });
  const north = saveBranch(ctx, { name: 'North', address: '5 Hill Rd', phone: '', userIds: [ann.id] }); // prettier-ignore
  expect(() => saveBranch(ctx, { name: 'North', address: null, phone: null, userIds: [] })).toThrow('already'); // prettier-ignore
  const south = saveBranch(ctx, { name: 'South', address: null, phone: null, userIds: [] });
  const page = createBookingPage(ctx, { title: 'Cut', durationMinutes: 30 });
  setBranch(ctx, 'page', page.id, north.id);
  expect(getBookingPage(ctx, page.id).location).toBe('5 Hill Rd');
  const who = createContact(ctx, { firstName: 'Bo', email: 'bo@x.com' });
  const mine = createFieldJob(ctx, { title: 'Hers', day: '2026-12-03', contactId: who.id, userId: ann.id }); // prettier-ignore
  expect(branchOf(ctx, 'visit', mine.id)).toBe(north.id);
  const free = createFieldJob(ctx, { title: 'Nobody', day: '2026-12-03', contactId: who.id });
  expect(branchOf(ctx, 'visit', free.id)).toBeNull();
  updateFieldJob(ctx, mine.id, { title: 'Still hers' });
  finishFieldJob(ctx, mine.id, { workDone: 'x' });
  const inv = createInvoice(ctx, { contactId: who.id, lines: [{ name: 'Cut', quantity: 1, unitPrice: 50 }] }); // prettier-ignore
  ctx.db.prepare('UPDATE field_jobs SET invoice_id = ? WHERE id = ?').run(inv.id, mine.id);
  expect(branchOf(ctx, 'invoice', inv.id)).toBe(north.id);
  issueInvoice(ctx, inv.id);
  recordPayment(ctx, inv.id, { amount: 50, method: 'cash' });
  expect(branchReport(ctx, '2026-12-01', '2026-12-31')).toEqual([
    { branchId: north.id, name: 'North', bookings: 0, visits: 1, paid: { GBP: 5000 } },
    { branchId: south.id, name: 'South', bookings: 0, visits: 0, paid: {} },
    { branchId: null, name: 'No place', bookings: 0, visits: 0, paid: {} },
  ]);
  saveBranch(ctx, { name: 'South', address: null, phone: null, userIds: [], archived: true }, south.id); // prettier-ignore
  expect(listBranches(ctx).map((b) => b.archivedAt !== null)).toEqual([false, true]);
});

it('reads who is on a business card', () => {
  expect(
    cardFromLines([
      'ACME PLUMBING LTD',
      'Dr. Maria van Dyke',
      'Managing Director',
      'T: +44 20 7946 0958',
      'maria@acme-plumbing.co.uk',
      'www.acme-plumbing.co.uk',
    ]),
  ).toMatchObject({
    firstName: 'Maria',
    lastName: 'van Dyke',
    email: 'maria@acme-plumbing.co.uk',
    jobTitle: 'Managing Director',
    website: 'acme-plumbing.co.uk',
  });
  const shouting = cardFromLines(['JOHN SMITH', 'Smith & Sons', 'john@smithsons.com', '07700 900123']); // prettier-ignore
  expect(shouting).toMatchObject({ firstName: 'John', lastName: 'Smith', company: 'Smith & Sons' });
  expect(shouting.phone.replace(/\D/g, '')).toContain('7700900123');
  expect(Object.values(cardFromLines(['12 34', '%%'])).every((v) => v === '')).toBe(true);
});

const SAID =
  'Good morning, this is Bloom. How can I help you today? I would like flowers for a wedding in June. That will be four hundred pounds. Oh, that is a lot more than I thought.';

it('gives tips only about words that were really said, and compares won with lost', async () => {
  const ctx = business();
  const who = createContact(ctx, { firstName: 'Bo', email: 'bo@x.com' });
  const line = createPipeline(ctx, {
    name: 'P',
    stages: [
      { name: 'New', probability: 0.1 },
      { name: 'Won', probability: 1, outcome: 'won' },
      { name: 'Lost', probability: 0, outcome: 'lost' },
    ],
  });
  const stage = (n: string) => line.stages.find((s) => s.name === n)?.id ?? '';
  const deal = createDeal(ctx, { name: 'Wedding', contactId: who.id, pipelineId: line.id });
  const note = addCallNote(ctx, undefined, { kind: 'call', title: 'C', dealId: deal.id, transcript: SAID }); // prettier-ignore
  let says = JSON.stringify({
    tips: [
      { tip: 'Ask what they want to spend first.', quote: 'That will be four hundred pounds.' },
      { tip: 'Made-up advice here.', quote: 'I never want to see you again.' },
    ],
  });
  const model = { chat: () => Promise.resolve({ content: says, toolCalls: [] }) } as unknown as ChatModel; // prettier-ignore
  expect(await coachCall(ctx, model, note.id)).toEqual([
    { tip: 'Ask what they want to spend first.', quote: 'That will be four hundred pounds.' },
  ]);
  says = 'sorry';
  await expect(coachCall(ctx, model, note.id)).rejects.toThrow('could not use');
  expect(wonAndLostCalls(ctx).won.calls).toBe(0);
  moveDeal(ctx, deal.id, stage('Won'));
  expect(wonAndLostCalls(ctx)).toMatchObject({
    won: { calls: 1, questions: 1, ourPercent: null },
    lost: { calls: 0, questions: 0 },
  });
});

it('stops emailing whoever Postmark says to stop', async () => {
  const ctx = business();
  createContact(ctx, { email: 'gone@x.com' });
  createContact(ctx, { email: 'stop@x.com' });
  const f = ((url: string) => {
    expect(url).toContain('/message-streams/broadcast/suppressions/dump');
    return Promise.resolve(
      Response.json({
        Suppressions: [
          { EmailAddress: 'gone@x.com', SuppressionReason: 'HardBounce' },
          { EmailAddress: 'stop@x.com', SuppressionReason: 'ManualSuppression' },
          { EmailAddress: 'angry@x.com', SuppressionReason: 'SpamComplaint' },
        ],
      }),
    );
  }) as typeof fetch;
  const account = { token: 't', stream: 'broadcast' };
  expect(await takePostmarkRefusals(ctx, account, f)).toBe(3);
  expect(await takePostmarkRefusals(ctx, account, f)).toBe(0);
  expect(
    ['gone', 'stop', 'angry'].map((n) => suppressionReason(ctx, 'email', `${n}@x.com`)),
  ).toEqual(['hard_bounce', 'unsubscribed', 'complaint']);
  expect(bulkMailbox(ctx)).toBeNull();
});

it('writes what Twilio asks for and says how the US registration stands', async () => {
  const ctx = business();
  createContact(ctx, { firstName: 'Al', phone: '+12025550123' });
  expect((await usTextState(ctx)).state).toBe('unknown');
  saveUsTextFacts(ctx, {
    legalName: 'Bloom Ltd',
    website: 'https://bloom.example',
    what: 'reminders',
    agree: 'Customers tick a box on our booking page to get reminders by text.',
  });
  const answers = usTextAnswers(ctx);
  // Twilio's own limits.
  for (const a of answers.filter((x) => /description|agree/.test(x.label))) {
    expect(a.text.length).toBeGreaterThanOrEqual(40);
  }
  expect(answers.filter((a) => a.label.startsWith('Sample')).every((a) => a.text.includes('Bloom') && a.text.includes('STOP'))).toBe(true); // prettier-ignore
  const account = {
    provider: 'twilio' as const,
    accountSid: `AC${'a'.repeat(32)}`,
    authToken: 'b'.repeat(32),
  };
  saveSmsAccount(ctx, { ...account, from: '+12025550100' });
  let statuses = ['IN_PROGRESS'];
  const f = ((url: string) =>
    Promise.resolve(
      Response.json(
        url.includes('Usa2p')
          ? { compliance: statuses.map((campaign_status) => ({ campaign_status })) }
          : { services: [{ sid: 'MG1' }] },
      ),
    )) as typeof fetch;
  expect((await usTextState(ctx, f)).state).toBe('waiting');
  statuses = ['FAILED', 'VERIFIED'];
  expect((await usTextState(ctx, f)).state).toBe('ready');
  statuses = [];
  expect((await usTextState(ctx, f)).state).toBe('missing');
  expect(usContacts(ctx)).toMatchObject({ people: 1, last: { state: 'missing' } });
  saveSmsAccount(ctx, { ...account, from: '+447700900000' });
  expect((await usTextState(ctx, f)).state).toBe('not-needed');
});

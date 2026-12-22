import { describe, expect, it } from 'vitest';
import {
  addReferral,
  adjustPoints,
  contactPoints,
  createContact,
  createCreditNote,
  createForm,
  createInvoice,
  createPartner,
  createUser,
  eraseContact,
  expirePoints,
  exportContactData,
  getInvoice,
  issueInvoice,
  listPartners,
  loyaltyOverview,
  mergeContacts,
  partnerDetails,
  pointsForInvoice,
  recordPayment,
  recordPayout,
  removeReferral,
  saveLoyaltySettings,
  saveSettings,
  seenBy,
  setUserAccess,
  settleRewards,
  spendPoints,
  submitForm,
  updatePartner,
} from '../src/index.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const owner = createUser(ctx, {
    name: 'Sam',
    email: 'sam@bloom.example',
    role: 'owner',
    password: 'correct horse battery',
  });
  const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', email: 'ann@mail.example' });
  const bob = createContact(ctx, { firstName: 'Bob', email: 'bob@mail.example' });
  return { ctx, owner, ann, bob };
}

/** An issued invoice for `amount` plus 20% tax when asked. */
function invoice(ctx: TestCtx, contactId: string, amount: number, more: object = {}) {
  ctx.advance(1000);
  const inv = createInvoice(ctx, {
    contactId,
    lines: [{ name: 'Flowers', quantity: 1, unitPrice: amount, ...more }],
  });
  return issueInvoice(ctx, inv.id);
}
function paid(ctx: TestCtx, contactId: string, amount: number, more: object = {}) {
  const inv = invoice(ctx, contactId, amount, more);
  return recordPayment(ctx, inv.id, { amount: inv.balanceCents / 100, method: 'cash' });
}
const RULES = { on: true, pointsPerUnit: 1, centsPerPoint: 1, expireMonths: null };

describe('loyalty points', () => {
  it('earns on paid invoices, gives back on credit notes, and never counts twice', () => {
    const { ctx, owner, ann } = setup();
    paid(ctx, ann.id, 50); // Before the programme.
    expect(contactPoints(ctx, ann.id)).toMatchObject({ on: false, points: 0, worthCents: 0 });
    ctx.advance(1000);
    saveLoyaltySettings(ctx, owner, { ...RULES, pointsPerUnit: 2 });
    const inv = invoice(ctx, ann.id, 100.6);
    recordPayment(ctx, inv.id, { amount: 50, method: 'cash' });
    expect(contactPoints(ctx, ann.id).points).toBe(0); // Not until it is paid in full.
    recordPayment(ctx, inv.id, { amount: 50.6, method: 'cash' });
    expect(contactPoints(ctx, ann.id)).toMatchObject({ points: 201, worthCents: 201 });
    settleRewards(ctx, inv.id);
    settleRewards(ctx, 'nothing');
    expect(contactPoints(ctx, ann.id).points).toBe(201);
    // New rates don't touch old points.
    saveLoyaltySettings(ctx, owner, RULES);
    createCreditNote(ctx, inv.id, { amount: 50.3 });
    expect(contactPoints(ctx, ann.id).points).toBe(100);
    createCreditNote(ctx, inv.id);
    const after = contactPoints(ctx, ann.id);
    expect(after.points).toBe(0);
    expect(after.changes.map((c) => [c.kind, c.points])).toEqual([
      ['taken_back', -100],
      ['taken_back', -101],
      ['earned', 201],
    ]);
    // An invoice in money without an exchange rate can't be valued.
    ctx.advance(1000);
    const usd = createInvoice(ctx, {
      contactId: ann.id,
      currency: 'USD',
      lines: [{ name: 'X', quantity: 1, unitPrice: 10 }],
    });
    issueInvoice(ctx, usd.id);
    recordPayment(ctx, usd.id, { amount: 10, method: 'cash' });
    expect(contactPoints(ctx, ann.id).points).toBe(0);
  });

  it('spends points as a discount, and gives them back when the sale is undone', () => {
    const { ctx, owner, ann, bob } = setup();
    expect(pointsForInvoice(ctx, invoice(ctx, ann.id, 5).id)).toBeNull();
    saveLoyaltySettings(ctx, owner, { ...RULES, centsPerPoint: 10 });
    adjustPoints(ctx, ann.id, { points: 300, note: 'Welcome present' });
    expect(() => {
      adjustPoints(ctx, ann.id, { points: -301, note: 'too many' });
    }).toThrow('that many');
    const inv = invoice(ctx, ann.id, 40);
    expect(pointsForInvoice(ctx, inv.id)).toMatchObject({ has: 300, most: 300 });
    expect(() => spendPoints(ctx, inv.id, 301)).toThrow('They have 300 points');
    expect(spendPoints(ctx, inv.id, 200)).toMatchObject({
      balanceCents: 2000,
      creditedCents: 2000,
    });
    expect(contactPoints(ctx, ann.id).points).toBe(100);
    recordPayment(ctx, inv.id, { amount: 20, method: 'cash' });
    // Points are earned on the 20.00 paid with money, not on the 20.00 paid with points.
    expect(contactPoints(ctx, ann.id).points).toBe(120);
    expect(() => spendPoints(ctx, inv.id, 10)).toThrow('open invoice');
    createCreditNote(ctx, inv.id);
    expect(contactPoints(ctx, ann.id).points).toBe(300);
    expect(contactPoints(ctx, ann.id).changes[0]).toMatchObject({ kind: 'returned', points: 200 });

    const small = invoice(ctx, ann.id, 5);
    expect(() => spendPoints(ctx, small.id, 51)).toThrow('at most 50');
    expect(spendPoints(ctx, small.id, 50)).toMatchObject({ status: 'paid', balanceCents: 0 });
    expect(contactPoints(ctx, ann.id).points).toBe(250);
    expect(loyaltyOverview(ctx)).toMatchObject({
      openPoints: 250,
      openCents: 2500,
      people: [{ name: 'Ann Lee', points: 250 }],
    });
    saveLoyaltySettings(ctx, owner, { ...RULES, centsPerPoint: 0.5 });
    const tiny = invoice(ctx, ann.id, 5);
    expect(() => spendPoints(ctx, tiny.id, 1)).toThrow('less than a cent');
    // Merging keeps every point; erasing removes them.
    adjustPoints(ctx, bob.id, { points: 5, note: 'Present' });
    mergeContacts(ctx, ann.id, bob.id);
    expect(contactPoints(ctx, ann.id).points).toBe(255);
    expect((exportContactData(ctx, ann.id).loyaltyPoints as unknown[]).length).toBeGreaterThan(3);
    eraseContact(ctx, ann.id, 'ann@mail.example');
    expect(loyaltyOverview(ctx).people).toEqual([]);
  });

  it('ends old points, using the oldest first', () => {
    const { ctx, owner, ann } = setup();
    expect(expirePoints(ctx)).toBe(0);
    saveLoyaltySettings(ctx, owner, { ...RULES, expireMonths: 12 });
    adjustPoints(ctx, ann.id, { points: 100, note: 'First' });
    ctx.advance(200 * DAY);
    adjustPoints(ctx, ann.id, { points: 50, note: 'Second' });
    adjustPoints(ctx, ann.id, { points: -30, note: 'Used in the shop' });
    expect(expirePoints(ctx)).toBe(0);
    ctx.advance(170 * DAY);
    expect(expirePoints(ctx)).toBe(1);
    expect(expirePoints(ctx)).toBe(0);
    expect(contactPoints(ctx, ann.id)).toMatchObject({ points: 50 });
    expect(contactPoints(ctx, ann.id).changes[0]).toMatchObject({ kind: 'expired', points: -70 });
  });

  it('only owners and admins set the rules; off and on again leaves a gap', () => {
    const { ctx, owner, ann } = setup();
    const kim = createUser(ctx, {
      name: 'Kim',
      email: 'kim@bloom.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    expect(() => saveLoyaltySettings(ctx, kim, RULES)).toThrow();
    saveLoyaltySettings(ctx, owner, { ...RULES, on: false });
    paid(ctx, ann.id, 10);
    expect(contactPoints(ctx, ann.id).points).toBe(0);
    ctx.advance(1000);
    saveLoyaltySettings(ctx, owner, RULES);
    paid(ctx, ann.id, 10);
    expect(contactPoints(ctx, ann.id).points).toBe(10);
  });
});

describe('referrals', () => {
  const TERMS = { reward: 'percent' as const, value: 10, everySale: false };

  it('rewards the partner once, without tax, and takes it back after a refund', () => {
    const { ctx, ann, bob } = setup();
    const p = createPartner(ctx, { contactId: ann.id, ...TERMS });
    expect(p).toMatchObject({ code: 'ann-lee', name: 'Ann Lee', value: 10, owed: [], people: 0 });
    addReferral(ctx, p.id, bob.id);
    const inv = paid(ctx, bob.id, 100, { taxPercent: 20 });
    expect(inv.totalCents).toBe(12_000);
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 1000 }]);
    settleRewards(ctx, inv.id);
    paid(ctx, bob.id, 500); // First sale only.
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 1000 }]);
    createCreditNote(ctx, inv.id, { amount: 60 });
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 500 }]);
    expect(() => recordPayout(ctx, p.id, { amount: 6 })).toThrow('Only £5.00 is owed');
    expect(recordPayout(ctx, p.id, { amount: 5, note: 'Bank transfer' }).owed).toEqual([]);
    createCreditNote(ctx, inv.id);
    // Paid out already, so the partner now owes it: it comes off the next reward.
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: -500 }]);
    expect(partnerDetails(ctx, p.id).rewards.map((r) => [r.kind, r.amountCents])).toEqual([
      ['taken_back', -500],
      ['paid_out', -500],
      ['taken_back', -500],
      ['earned', 1000],
    ]);
    expect(() => {
      removeReferral(ctx, bob.id);
    }).toThrow('stays');
  });

  it('gives a fixed amount once, or a share of every sale', () => {
    const { ctx, ann, bob } = setup();
    const cat = createContact(ctx, { email: 'cat@mail.example' });
    const p = createPartner(ctx, {
      contactId: ann.id,
      reward: 'fixed',
      value: 20,
      everySale: false,
    });
    expect(() => updatePartner(ctx, p.id, { everySale: true })).toThrow('first sale only');
    addReferral(ctx, p.id, bob.id);
    const inv = paid(ctx, bob.id, 100);
    createCreditNote(ctx, inv.id, { amount: 99 });
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 2000 }]);
    createCreditNote(ctx, inv.id);
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([]);
    // The first sale was undone completely, so the next one counts as the first.
    paid(ctx, bob.id, 10);
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 2000 }]);

    updatePartner(ctx, p.id, {
      reward: 'percent',
      value: 5,
      everySale: true,
      code: 'anns-friends',
    });
    addReferral(ctx, p.id, cat.id);
    paid(ctx, cat.id, 100);
    paid(ctx, cat.id, 100);
    paid(ctx, cat.id, 0.05); // Rounds to nothing.
    expect(partnerDetails(ctx, p.id).partner.owed).toEqual([{ currency: 'GBP', cents: 3000 }]);
    updatePartner(ctx, p.id, { active: false });
    paid(ctx, cat.id, 100);
    expect(listPartners(ctx)[0]).toMatchObject({
      active: false,
      people: 2,
      owed: [{ currency: 'GBP', cents: 3000 }],
    });
  });

  it('refuses self-referral, circles, customers and second claims', () => {
    const { ctx, ann, bob } = setup();
    const p = createPartner(ctx, { contactId: ann.id, ...TERMS });
    expect(() => createPartner(ctx, { contactId: ann.id, ...TERMS })).toThrow('partner already');
    expect(() => createPartner(ctx, { contactId: bob.id, code: 'ann-lee', ...TERMS })).toThrow(
      'taken',
    );
    const q = createPartner(ctx, { contactId: bob.id, ...TERMS });
    expect(q.code).toBe('bob');
    expect(() => updatePartner(ctx, q.id, { code: 'ann-lee' })).toThrow('taken');
    const add = (partner: string, contact: string) => () => {
      addReferral(ctx, partner, contact);
    };
    expect(add(p.id, ann.id)).toThrow('themselves');
    addReferral(ctx, p.id, bob.id);
    expect(add(p.id, bob.id)).toThrow('already');
    expect(add(q.id, ann.id)).toThrow('other way round');
    const old = createContact(ctx, { email: 'old@mail.example' });
    paid(ctx, old.id, 10);
    expect(add(p.id, old.id)).toThrow('customer before');
    const fresh = createContact(ctx, { email: 'fresh@mail.example' });
    updatePartner(ctx, q.id, { active: false });
    expect(add(q.id, fresh.id)).toThrow('switched off');
    addReferral(ctx, p.id, fresh.id);
    removeReferral(ctx, fresh.id);
    expect(partnerDetails(ctx, p.id).people.map((x) => x.name)).toEqual(['Bob']);
    const none = createContact(ctx, { phone: '+447700900123' });
    expect(createPartner(ctx, { contactId: none.id, ...TERMS }).code).toMatch(/^friend-/);
    expect(() => updatePartner(ctx, 'nope', {})).toThrow('not found');
  });

  it('counts new people who come in through a partner’s link', () => {
    const { ctx, ann, bob } = setup();
    const p = createPartner(ctx, { contactId: ann.id, ...TERMS });
    const form = createForm(ctx, {
      id: 'ask',
      name: 'Ask us',
      fields: [{ key: 'email', label: 'Email', type: 'email', saveTo: 'email', required: true }],
    });
    const send = (email: string, key: string, more: Record<string, string>) =>
      submitForm(ctx, form.id, { email, ...more }, { key }).contactId;
    const link = { _utm_medium: 'referral', _utm_content: 'ANN-LEE' };
    const dee = send('dee@mail.example', '1', link);
    send('dee@mail.example', '1', link);
    send('bob@mail.example', '2', link); // Known already.
    send('eve@mail.example', '3', { ...link, _utm_content: 'nobody' });
    send('fay@mail.example', '4', { _utm_medium: 'email' });
    expect(partnerDetails(ctx, p.id).people).toMatchObject([
      { contactId: dee, source: 'Their link, form "Ask us"' },
    ]);
    updatePartner(ctx, p.id, { active: false });
    send('gus@mail.example', '5', link);
    expect(listPartners(ctx)[0]?.people).toBe(1);
    expect(bob.id).not.toBe(dee);
  });

  it('survives merging and erasing, and hides what someone limited may not see', async () => {
    const { ctx, ann, bob } = setup();
    const cat = createContact(ctx, { firstName: 'Cat', email: 'cat@mail.example' });
    const p = createPartner(ctx, { contactId: ann.id, ...TERMS });
    const q = createPartner(ctx, { contactId: bob.id, ...TERMS });
    addReferral(ctx, q.id, cat.id);
    paid(ctx, cat.id, 100);
    addReferral(ctx, p.id, bob.id);
    mergeContacts(ctx, ann.id, bob.id);
    // One partner is left with both lists, and nobody brought themselves in.
    expect(listPartners(ctx)).toMatchObject([
      { id: p.id, people: 1, owed: [{ currency: 'GBP', cents: 1000 }] },
    ]);
    const kim = createUser(ctx, {
      name: 'Kim',
      email: 'kim@bloom.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    await seenBy(ctx, setUserAccess(ctx, kim.id, { sees: 'own', team: null }), (c) => {
      expect(listPartners(c)).toEqual([]);
      expect(loyaltyOverview(c).people).toEqual([]);
    });
    expect(exportContactData(ctx, cat.id)).toMatchObject({
      referredBySomeone: [{ source: 'Added by hand' }],
    });
    eraseContact(ctx, ann.id, 'ann@mail.example');
    expect(listPartners(ctx)).toMatchObject([
      { name: 'Someone who was erased', active: false, owed: [{ cents: 1000 }] },
    ]);
    expect(listPartners(ctx)[0]?.code).toMatch(/^gone-/);
    expect(
      getInvoice(ctx, String(ctx.db.prepare('SELECT id FROM invoices').pluck().get())).status,
    ).toBe('paid');
  });
});

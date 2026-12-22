import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addMailNote,
  addToList,
  answerTicket,
  campaignTemplates,
  changeTextCampaign,
  checkTextDeliveries,
  collectTextFiles,
  contactTimeline,
  createContact,
  createHandPickedList,
  createUser,
  deleteTextCampaign,
  dropHeldText,
  eraseContact,
  exportContactData,
  getAgeCheck,
  getMail,
  getSubscription,
  getTextCampaign,
  heldTexts,
  initWorkspace,
  isOldEnough,
  keepBirthDates,
  keepHeldText,
  keepsBirthDates,
  listMail,
  listTextCampaigns,
  mergeContacts,
  noteAgeAsked,
  noteSentText,
  previewTextCampaign,
  readTextFile,
  receiveSms,
  receiveTwilioSms,
  recordAge,
  removeAgeCheck,
  replyToMail,
  replyToText,
  saveRelayConnection,
  saveSettings,
  saveSmsAccount,
  saveTextCampaign,
  saveTextPrices,
  seenBy,
  sendDueTexts,
  sendSms,
  setMailStatus,
  setMarketingApproval,
  setUserAccess,
  startTextCampaign,
  subscribe,
  suppress,
  suppressionReason,
  takeTextsIn,
  textCampaignResults,
  textDetails,
  textPrices,
  ticketFromMail,
  ticketMessages,
  twilioSignature,
  unsubscribe,
  type OutgoingSms,
  type SmsTransport,
  type WhatsAppTemplate,
} from '../src/index.js';
import { ageOn } from '../src/channels/ageCheck.js';
import { readBirthDate } from '../src/util/birthDate.js';
import { makeCtx, tempDir } from './helpers.js';

const HOUR = 3_600_000;
const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(40)]);
const TEMPLATE: WhatsAppTemplate = {
  id: `HX${'a'.repeat(32)}`,
  name: 'spring_offer',
  language: 'en',
  body: 'Hi {{1}}, our spring roses are in. Reply STOP to stop.',
  variables: { '1': 'Ann' },
  status: 'approved',
  category: 'MARKETING',
};

function fake() {
  const t = {
    sent: [] as OutgoingSms[],
    fail: null as string | null,
    list: [TEMPLATE],
    results: new Map<string, { result: 'delivered' | 'undelivered'; reason: string | null }>(),
    pictures: new Map<string, Buffer | null>(),
    send: (sms: OutgoingSms) => {
      if (t.fail !== null) return Promise.reject(new Error(t.fail));
      t.sent.push(sms);
      return Promise.resolve({ providerMessageId: `SM${String(t.sent.length)}` });
    },
    templates: () => Promise.resolve(t.list),
    delivery: (id: string) => Promise.resolve(t.results.get(id) ?? null),
    media: (url: string) => Promise.resolve(t.pictures.get(url) ?? null),
  };
  return t satisfies SmsTransport;
}

/** 10:00 in London, with a list of three people who agreed to texts. */
function setup() {
  const ctx = makeCtx();
  ctx.advance(10 * HOUR);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  const owner = createUser(ctx, {
    name: 'Sam',
    email: 'sam@bloom.example',
    role: 'owner',
    password: 'correct horse battery',
  });
  const list = createHandPickedList(ctx, { name: 'Regulars' });
  const people = ['Ann', 'Bob', 'Cat'].map((firstName, i) =>
    createContact(ctx, { firstName, phone: `+4477009001${String(i)}0` }),
  );
  for (const p of people)
    subscribe(ctx, p.id, { channel: 'sms', basis: 'consent', source: 'till' });
  addToList(ctx, { id: list.id, contactIds: people.map((p) => p.id) });
  const [ann, bob, cat] = people;
  if (ann === undefined || bob === undefined || cat === undefined) throw new Error('no people');
  return { ctx, owner, list, ann, bob, cat, t: fake() };
}

const incoming = (
  s: ReturnType<typeof setup>,
  phone: string | null,
  text: string,
  key: string,
  more: { via?: 'sms' | 'whatsapp'; media?: string[] } = {},
) => receiveSms(s.ctx, { from: phone ?? '', text, key, at: s.ctx.now(), ...more });

describe('text campaigns', () => {
  it('previews length, cost and who will not get it, then sends once to each number', async () => {
    const s = setup();
    const { ctx, t, ann, bob } = s;
    const twin = createContact(ctx, { firstName: 'Twin', phone: ann.phone ?? '' });
    subscribe(ctx, twin.id, { channel: 'sms', basis: 'consent', source: 'till' });
    const quiet = createContact(ctx, { firstName: 'Quiet', phone: '+447700900999' });
    addToList(ctx, { id: s.list.id, contactIds: [twin.id, quiet.id] });
    const c = saveTextCampaign(ctx, {
      name: 'Spring',
      via: 'sms',
      segmentId: s.list.id,
      body: 'Hi {{firstName}}, roses are in 🌹',
    });
    expect(c).toMatchObject({ status: 'draft', segmentName: 'Regulars', asksAge: false });
    let p = previewTextCampaign(ctx, c.id);
    expect(p).toMatchObject({
      people: 5,
      willGet: 3,
      parts: 1,
      unicode: true,
      units: 3,
      costCents: null,
      currency: 'GBP',
      waitsUntil: null,
      noOptOut: false,
      example: { name: 'Ann', text: 'Hi Ann, roses are in 🌹\nReply STOP to opt out' },
    });
    expect(p.blocked).toEqual([
      { reason: 'someone else in the list has the same number', people: 1 },
      { reason: "the contact hasn't agreed to sms marketing", people: 1 },
    ]);
    expect(textPrices(ctx)).toEqual({ sms: null, whatsapp: null });
    saveTextPrices(ctx, { sms: 0.04, whatsapp: null });
    p = previewTextCampaign(ctx, c.id);
    expect(p.costCents).toBe(12);

    await startTextCampaign(ctx, t, c.id, s.owner);
    // Bob says STOP between starting and sending.
    incoming(s, bob.phone, 'STOP', 'b1');
    expect(await sendDueTexts(ctx, t)).toBe(2);
    expect(await sendDueTexts(ctx, t)).toBe(0);
    expect(t.sent.map((x) => x.to)).toEqual([ann.phone, s.cat.phone]);
    expect(getTextCampaign(ctx, c.id)).toMatchObject({ status: 'done', startedBy: 'Sam' });
    await expect(startTextCampaign(ctx, t, c.id, s.owner)).rejects.toThrow('started already');

    t.results.set('SM1', { result: 'delivered', reason: null });
    t.results.set('SM2', { result: 'undelivered', reason: 'That number cannot receive texts' });
    expect(await checkTextDeliveries(ctx, t)).toBe(2);
    expect(await checkTextDeliveries(ctx, t)).toBe(0);
    ctx.advance(HOUR);
    incoming(s, ann.phone, 'Lovely, keep me ten', 'a1');
    incoming(s, s.cat.phone, 'stop', 'c1');
    expect(textCampaignResults(ctx, c.id)).toMatchObject({
      people: 5,
      waiting: 0,
      sent: 2,
      delivered: 1,
      undelivered: 1,
      replied: 1,
      stopped: 1,
      failed: [],
    });
    expect(textCampaignResults(ctx, c.id).skipped).toHaveLength(3);
    deleteTextCampaign(ctx, c.id);
    expect(listTextCampaigns(ctx)).toEqual([]);
  });

  it('waits at night, pauses, goes on, stops, and gives up when the account is broken', async () => {
    const s = setup();
    const { ctx, t } = s;
    const make = (name: string) =>
      saveTextCampaign(ctx, { name, via: 'sms', segmentId: s.list.id, body: 'Hello' });
    const c = make('Night');
    ctx.advance(12 * HOUR); // 22:00
    expect(previewTextCampaign(ctx, c.id).waitsUntil).toBe('2026-12-04T08:00:00.000Z');
    await startTextCampaign(ctx, t, c.id, s.owner);
    expect(await sendDueTexts(ctx, t)).toBe(0);
    expect(() => {
      deleteTextCampaign(ctx, c.id);
    }).toThrow('Stop the campaign first');
    expect(() =>
      saveTextCampaign(ctx, { name: 'x', via: 'sms', segmentId: s.list.id, body: 'x' }, c.id),
    ).toThrow('no longer be changed');
    changeTextCampaign(ctx, c.id, 'pause');
    ctx.advance(11 * HOUR); // 09:00
    expect(await sendDueTexts(ctx, t)).toBe(0);
    changeTextCampaign(ctx, c.id, 'resume');
    t.fail = 'Twilio asked us to slow down. The text will be tried again.';
    expect(await sendDueTexts(ctx, t)).toBe(0);
    expect(textCampaignResults(ctx, c.id).waiting).toBe(3);
    changeTextCampaign(ctx, c.id, 'stop');
    expect(textCampaignResults(ctx, c.id).skipped).toEqual([
      { reason: 'the campaign was stopped', people: 3 },
    ]);
    expect(() => changeTextCampaign(ctx, c.id, 'resume')).toThrow("can't be resumed");
    expect(() => changeTextCampaign(ctx, c.id, 'stop')).toThrow("can't be stopped");

    for (let i = 0; i < 4; i++) {
      const p = createContact(ctx, {
        firstName: `N${String(i)}`,
        phone: `+44770090020${String(i)}`,
      });
      subscribe(ctx, p.id, { channel: 'sms', basis: 'consent', source: 'till' });
      addToList(ctx, { id: s.list.id, contactIds: [p.id] });
    }
    const d = make('Broken');
    await startTextCampaign(ctx, t, d.id, s.owner);
    t.fail = 'Twilio refused the Account SID';
    await sendDueTexts(ctx, t);
    expect(getTextCampaign(ctx, d.id)).toMatchObject({
      status: 'paused',
      problem: 'Twilio refused the Account SID',
    });
    expect(textCampaignResults(ctx, d.id)).toMatchObject({
      waiting: 2,
      failed: [{ reason: 'Twilio refused the Account SID', people: 5 }],
    });
  });

  it('never sends again to someone when SAM was closed half-way, and copes with erased people', async () => {
    const s = setup();
    const { ctx, t, ann, bob, cat } = s;
    const c = saveTextCampaign(ctx, { name: 'Half', via: 'sms', segmentId: s.list.id, body: 'Hi' });
    await startTextCampaign(ctx, t, c.id, s.owner);
    ctx.db
      .prepare(
        "INSERT INTO messages (id, channel, contact_id, to_address, status, idempotency_key, created_at) VALUES ('m', 'sms', ?, 'x', 'sending', ?, ?)",
      )
      .run(ann.id, `textcampaign:${c.id}:${ann.id}`, ctx.now().toISOString());
    const send = t.send;
    t.send = (sms) => {
      // Cat is erased while Bob's text is on its way.
      eraseContact(ctx, cat.id, 'Cat');
      return send(sms);
    };
    expect(await sendDueTexts(ctx, t)).toBe(1);
    expect(t.sent.map((x) => x.to)).toEqual([bob.phone]);
    expect(textCampaignResults(ctx, c.id)).toMatchObject({ people: 2, sent: 1 });
    expect(textCampaignResults(ctx, c.id).failed[0]?.reason).toMatch(/not certain/);
  });

  it('checks what is typed, the approval rule and an empty audience', async () => {
    const s = setup();
    const { ctx, t } = s;
    const base = { name: 'X', segmentId: s.list.id };
    expect(() => saveTextCampaign(ctx, { ...base, via: 'sms' })).toThrow('write the text first');
    expect(() => saveTextCampaign(ctx, { ...base, via: 'whatsapp' })).toThrow('approved template');
    expect(() => saveTextCampaign(ctx, { ...base, via: 'whatsapp', asksAge: true })).toThrow(
      /by text/,
    );
    const empty = saveTextCampaign(ctx, { ...base, via: 'sms', body: '{{lastName}}' });
    expect(previewTextCampaign(ctx, empty.id).blocked).toEqual([
      { reason: 'the text would be empty', people: 3 },
    ]);
    await expect(startTextCampaign(ctx, t, empty.id, s.owner)).rejects.toThrow('Nobody');
    const long = saveTextCampaign(ctx, { ...base, via: 'sms', body: 'x'.repeat(1590) });
    expect(previewTextCampaign(ctx, long.id).blocked[0]?.reason).toMatch(/longer than 1600/);
    setMarketingApproval(ctx, s.owner, true);
    const staff = createUser(ctx, {
      name: 'Kim',
      email: 'kim@bloom.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    const c = saveTextCampaign(ctx, { ...base, via: 'sms', body: 'Hi' });
    await expect(startTextCampaign(ctx, t, c.id, staff)).rejects.toThrow('approved here first');
    await startTextCampaign(ctx, t, c.id, s.owner);
    ctx.db.prepare('DELETE FROM segments WHERE id = ?').run(s.list.id);
    expect(() => previewTextCampaign(ctx, empty.id)).toThrow('The list was deleted');
  });

  it('sends WhatsApp only with an approved template, to people who agreed to WhatsApp', async () => {
    const s = setup();
    const { ctx, t, ann } = s;
    const { status: _s, category: _c, ...chosen } = TEMPLATE;
    const c = saveTextCampaign(ctx, {
      name: 'WA',
      via: 'whatsapp',
      segmentId: s.list.id,
      template: { ...chosen, variables: { '1': '{{firstName}}' } },
    });
    // Agreeing to texts is not agreeing to WhatsApp.
    expect(previewTextCampaign(ctx, c.id)).toMatchObject({
      willGet: 0,
      blocked: [{ reason: "the contact hasn't agreed to WhatsApp marketing", people: 3 }],
    });
    subscribe(ctx, ann.id, { channel: 'whatsapp', basis: 'consent', source: 'form' });
    expect(previewTextCampaign(ctx, c.id)).toMatchObject({ willGet: 1, units: 1, noOptOut: false });
    t.list = [{ ...TEMPLATE, status: 'paused' }];
    await expect(startTextCampaign(ctx, t, c.id, s.owner)).rejects.toThrow('it says: paused');
    t.list = [{ ...TEMPLATE, body: 'Other words' }];
    await expect(startTextCampaign(ctx, t, c.id, s.owner)).rejects.toThrow('was changed');
    t.list = [];
    await expect(startTextCampaign(ctx, t, c.id, s.owner)).rejects.toThrow('not found');
    await expect(campaignTemplates({ send: t.send })).rejects.toThrow('practice copy');
    t.list = [TEMPLATE];
    await startTextCampaign(ctx, t, c.id, s.owner);
    await sendDueTexts(ctx, t);
    expect(t.sent).toEqual([
      expect.objectContaining({
        via: 'whatsapp',
        text: 'Hi Ann, our spring roses are in. Reply STOP to stop.',
        template: { id: TEMPLATE.id, variables: { '1': 'Ann' } },
      }),
    ]);
    // A gap nobody can fill is a reason, not an error from WhatsApp.
    const gap = saveTextCampaign(ctx, {
      name: 'Gap',
      via: 'whatsapp',
      segmentId: s.list.id,
      template: { ...chosen, variables: { '1': '{{lastName}}' } },
    });
    expect(previewTextCampaign(ctx, gap.id).blocked[0]?.reason).toMatch(/WhatsApp marketing|gap/);
    expect(previewTextCampaign(ctx, gap.id).willGet).toBe(0);
    // STOP on WhatsApp ends texts too, START on WhatsApp brings back both.
    incoming(s, ann.phone, 'STOP', 'w1', { via: 'whatsapp' });
    expect(getSubscription(ctx, ann.id, 'whatsapp')?.status).toBe('unsubscribed');
    expect(suppressionReason(ctx, 'sms', ann.phone ?? '')).toBe('unsubscribed');
    incoming(s, ann.phone, 'START', 'w2', { via: 'whatsapp' });
    expect(getSubscription(ctx, ann.id, 'whatsapp')?.status).toBe('subscribed');
    expect(getSubscription(ctx, ann.id, 'sms')?.status).toBe('subscribed');
    unsubscribe(ctx, ann.id, 'sms', 'asked in the shop');
    const m = await sendSms(ctx, t, { contactId: ann.id, text: 'Hi', via: 'whatsapp' });
    expect(m.status).toBe('suppressed');
  });
});

describe('the age question', () => {
  it('reads dates of birth', () => {
    const on = '2026-12-03';
    expect(readBirthDate('5 March 1990', on)).toEqual(['1990-03-05']);
    expect(readBirthDate('1990-03-05', on)).toEqual(['1990-03-05']);
    expect(readBirthDate('born 03/04/2008', on)).toEqual(['2008-04-03', '2008-03-04']);
    expect(readBirthDate('25/12/90', on)).toEqual(['1990-12-25']);
    expect(readBirthDate('1.2.05', on)).toEqual(['2005-02-01', '2005-01-02']);
    expect(readBirthDate('31/02/1990', on)).toEqual([]);
    expect(readBirthDate('5 March', on)).toEqual([]);
    expect(readBirthDate('see you 5 May 2027', on)).toEqual([]);
    expect(ageOn('2008-12-03', on)).toBe(18);
    expect(ageOn('2008-12-04', on)).toBe(17);
  });

  it('asks a list, keeps what they said and only then sends about wine', async () => {
    const s = setup();
    const { ctx, t, ann, bob, cat } = s;
    const wine = saveTextCampaign(ctx, {
      name: 'Wine',
      via: 'sms',
      segmentId: s.list.id,
      body: 'New reds are in',
      minAge: 18,
    });
    expect(previewTextCampaign(ctx, wine.id).blocked).toEqual([
      { reason: "they haven't confirmed being 18 or over", people: 3 },
    ]);
    expect(() =>
      saveTextCampaign(ctx, { name: 'Ask', via: 'sms', segmentId: s.list.id, asksAge: true }),
    ).toThrow('choose the age');
    const ask = saveTextCampaign(ctx, {
      name: 'Ask',
      via: 'sms',
      segmentId: s.list.id,
      asksAge: true,
      minAge: 18,
    });
    expect(ask.body).toMatch(/^Bloom: .*Are you 18 or over\?/);
    await startTextCampaign(ctx, t, ask.id, s.owner);
    await sendDueTexts(ctx, t);
    expect(getAgeCheck(ctx, ann.id)).toMatchObject({ status: 'asked', minAge: 18 });
    expect(incoming(s, ann.phone, 'Yes!', '1').action).toBe('age_answered');
    expect(incoming(s, bob.phone, 'no', '2').action).toBe('age_answered');
    // Not an answer: a person reads it.
    expect(incoming(s, cat.phone, 'why do you ask', '3').action).toBe('recorded');
    expect(incoming(s, cat.phone, '03/04/2008', '4').action).toBe('age_answered');
    expect(getAgeCheck(ctx, ann.id)).toMatchObject({
      status: 'confirmed',
      words: 'Yes!',
      how: 'text',
      answeredAt: ctx.now().toISOString(),
    });
    expect(getAgeCheck(ctx, cat.id)).toMatchObject({
      status: 'confirmed',
      words: 'Sent their date of birth',
      birthDate: null,
    });
    // The date itself is nowhere.
    expect(JSON.stringify(contactTimeline(ctx, cat.id).items)).not.toContain('03/04/2008');
    expect(textCampaignResults(ctx, ask.id)).toMatchObject({ sent: 3, replied: 3 });
    expect(previewTextCampaign(ctx, wine.id)).toMatchObject({ willGet: 2 });
    const again = saveTextCampaign(ctx, {
      name: 'Ask again',
      via: 'sms',
      segmentId: s.list.id,
      asksAge: true,
      minAge: 18,
    });
    expect(previewTextCampaign(ctx, again.id).blocked).toEqual([
      { reason: 'they already confirmed their age', people: 2 },
      { reason: 'they said they are younger', people: 1 },
    ]);
  });

  it('takes the careful reading, forgets old questions and keeps birthdays only when told to', () => {
    const s = setup();
    const { ctx, ann, bob, cat } = s;
    expect(incoming(s, ann.phone, 'yes', '0').action).toBe('subscribed');
    noteAgeAsked(ctx, ann.id, 18);
    // 17 one way round, 18 the other.
    incoming(s, ann.phone, '01/12/2008', '1');
    expect(getAgeCheck(ctx, ann.id)?.status).toBe('confirmed');
    noteAgeAsked(ctx, bob.id, 18);
    incoming(s, bob.phone, '02/12/2008', '2'); // 2 December or 12 February: both 18.
    expect(getAgeCheck(ctx, bob.id)?.status).toBe('confirmed');
    noteAgeAsked(ctx, cat.id, 18);
    incoming(s, cat.phone, '12/11/2008', '3'); // 12 November (18) or 11 December (17).
    expect(getAgeCheck(ctx, cat.id)?.status).toBe('refused');
    noteAgeAsked(ctx, cat.id, 18);
    incoming(s, cat.phone, 'yes 17', '4');
    expect(getAgeCheck(ctx, cat.id)?.status).toBe('refused');
    noteAgeAsked(ctx, cat.id, 18);
    ctx.advance(8 * 24 * HOUR);
    expect(incoming(s, cat.phone, 'yes', '5').action).toBe('subscribed');

    expect(keepsBirthDates(ctx)).toBe(false);
    keepBirthDates(ctx, true);
    expect(keepsBirthDates(ctx)).toBe(true);
    noteAgeAsked(ctx, cat.id, 18);
    incoming(s, cat.phone, '20 December 2009', '6');
    expect(getAgeCheck(ctx, cat.id)).toMatchObject({ status: 'refused', birthDate: '2009-12-20' });
    expect(isOldEnough(ctx, cat.id, 16)).toBe(true);
    expect(isOldEnough(ctx, cat.id, 18)).toBe(false);
    ctx.advance(380 * 24 * HOUR);
    expect(isOldEnough(ctx, cat.id, 18)).toBe(true);
    noteAgeAsked(ctx, cat.id, 18); // Nothing to ask any more.
    expect(getAgeCheck(ctx, cat.id)?.birthDate).toBe('2009-12-20');
    keepBirthDates(ctx, false);
    expect(getAgeCheck(ctx, cat.id)?.birthDate).toBeNull();

    recordAge(ctx, cat.id, { minAge: 18, confirmed: true, words: 'Showed a driving licence' });
    expect(getAgeCheck(ctx, cat.id)).toMatchObject({ how: 'team', status: 'confirmed' });
    expect(() => recordAge(ctx, cat.id, { minAge: 5, confirmed: true, words: 'ok' })).toThrow();
    removeAgeCheck(ctx, cat.id);
    expect(getAgeCheck(ctx, cat.id)).toBeNull();
  });
});

describe('texts in the team inbox', () => {
  it('keeps one conversation per person and channel, with what was sent before', async () => {
    const s = setup();
    const { ctx, t, ann } = s;
    // Texts from before the inbox had them are there, but nobody has to answer them.
    incoming(s, ann.phone, 'An old one', 'old');
    expect(takeTextsIn(ctx)).toBe(1);
    expect(listMail(ctx, { channel: 'sms' }).items[0]).toMatchObject({ status: 'done', unread: 0 });
    ctx.advance(HOUR);
    await sendSms(ctx, t, { contactId: ann.id, text: 'Roses are in' });
    ctx.advance(HOUR);
    incoming(s, ann.phone, 'Keep me ten', 'n1');
    incoming(s, ann.phone, 'Hello on WhatsApp', 'n2', { via: 'whatsapp' });
    expect(takeTextsIn(ctx)).toBe(2);
    expect(takeTextsIn(ctx)).toBe(0);
    const [text] = listMail(ctx, { channel: 'sms' }).items;
    expect(text).toMatchObject({
      contactName: 'Ann',
      status: 'open',
      unread: 1,
      preview: 'Keep me ten',
      subject: 'Text messages',
    });
    expect(listMail(ctx).items).toHaveLength(2);
    expect(listMail(ctx, { search: '7700900100' }).items).toHaveLength(2);
    const id = text?.id ?? '';
    const mail = getMail(ctx, id);
    expect(mail.messages.map((m) => [m.kind, m.body])).toEqual([
      ['in', 'An old one'],
      ['out', 'Roses are in\nReply STOP to opt out'],
      ['in', 'Keep me ten'],
    ]);
    expect(mail).toMatchObject({ replyTo: ann.phone, others: [] });
    expect(textDetails(ctx, id)).toMatchObject({ files: [] });

    addMailNote(ctx, id, 'We have 20 left');
    const me = { ...ctx, actor: { kind: 'user' as const, id: s.owner.id, name: 'Sam' } };
    const answered = await replyToText(me, t, id, { body: 'Done!', done: true });
    expect(answered).toMatchObject({ status: 'done', unread: 0, assigneeId: s.owner.id });
    expect(t.sent.at(-1)).toEqual(expect.objectContaining({ text: 'Done!', via: 'sms' }));
    expect(getMail(ctx, id).messages.at(-1)).toMatchObject({ kind: 'out', body: 'Done!' });
    await expect(
      replyToMail(ctx, { send: () => Promise.reject(new Error('no')) }, id, { body: 'x' }),
    ).rejects.toThrow('Answer by text');

    // STOP needs no answer, and ends answers.
    incoming(s, ann.phone, 'STOP', 'n3');
    takeTextsIn(ctx);
    expect(listMail(ctx, { channel: 'sms' }).items[0]?.status).toBe('done');
    await expect(replyToText(ctx, t, id, { body: 'x' })).rejects.toThrow('no more texts');
  });

  it('follows WhatsApp’s 24 hours, refuses when it can’t be sent, and moves on to tickets', async () => {
    const s = setup();
    const { ctx, t, ann } = s;
    takeTextsIn(ctx);
    incoming(s, ann.phone, 'My vase broke', 'v1', { via: 'whatsapp' });
    takeTextsIn(ctx);
    const id = listMail(ctx).items[0]?.id ?? '';
    expect(textDetails(ctx, id).whatsappOpenUntil).toBe('2026-12-04T10:00:00.000Z');
    await replyToText(ctx, t, id, { body: 'Sorry! We will look.' });
    expect(t.sent.at(-1)?.via).toBe('whatsapp');
    ctx.advance(25 * HOUR);
    expect(textDetails(ctx, id).whatsappOpenUntil).toBeNull();
    await expect(replyToText(ctx, t, id, { body: 'x' })).rejects.toThrow('24 hours');
    incoming(s, ann.phone, 'Any news?', 'v2', { via: 'whatsapp' });
    takeTextsIn(ctx);
    t.fail = 'Twilio is down';
    await expect(replyToText(ctx, t, id, { body: 'x' })).rejects.toThrow('Twilio is down');
    t.fail = null;
    const ticket = ticketFromMail(ctx, id);
    expect(ticket.channel).toBe('sms');
    await expect(replyToText(ctx, t, id, { body: 'x' })).rejects.toThrow('ticket');
    await answerTicket(ctx, ticket.id, { body: 'A new one is on its way' }, { sms: t });
    expect(t.sent.at(-1)).toMatchObject({ via: 'whatsapp', text: 'A new one is on its way' });
    incoming(s, ann.phone, 'Thanks', 'v3', { via: 'whatsapp' });
    takeTextsIn(ctx);
    expect(ticketMessages(ctx, ticket.id).map((m) => m.body)).toContain('Thanks');
    // Once that ticket is closed, a new text starts a new conversation.
    ctx.db.prepare("UPDATE tickets SET status = 'closed' WHERE id = ?").run(ticket.id);
    incoming(s, ann.phone, 'Do you sell tulips?', 'v4', { via: 'whatsapp' });
    takeTextsIn(ctx);
    expect(listMail(ctx).items).toHaveLength(2);

    const other = createContact(ctx, { email: 'x@mail.example', firstName: 'X' });
    const gone = listMail(ctx).items.find((m) => m.ticketId === null)?.id ?? '';
    ctx.db.prepare('UPDATE mail_conversations SET contact_id = ? WHERE id = ?').run(other.id, gone);
    await expect(replyToText(ctx, t, gone, { body: 'x' })).rejects.toThrow('no phone number');
    ctx.db.prepare("UPDATE mail_conversations SET channel = 'email' WHERE id = ?").run(gone);
    await expect(replyToText(ctx, t, gone, { body: 'x' })).rejects.toThrow('wrote by email');
  });

  it('holds texts from unknown numbers until someone says who it is', () => {
    const s = setup();
    const { ctx, cat } = s;
    takeTextsIn(ctx);
    expect(incoming(s, '+15550001111', 'Do you deliver?', 'u1').action).toBe('unknown_sender');
    incoming(s, '+15550001111', 'Do you deliver?', 'u1');
    incoming(s, '+15550001111', 'Hello?', 'u2');
    incoming(s, '+15550002222', 'Spam', 'u3');
    incoming(s, '+15550003333', 'STOP', 'u4');
    expect(suppressionReason(ctx, 'sms', '+15550003333')).toBe('unsubscribed');
    const held = heldTexts(ctx);
    expect(held.map((h) => h.body).sort()).toEqual(['Do you deliver?', 'Hello?', 'Spam']);
    const of = (body: string) => held.find((h) => h.body === body)?.id ?? '';
    dropHeldText(ctx, of('Spam'));
    expect(() => {
      dropHeldText(ctx, of('Spam'));
    }).toThrow('not found');
    expect(() => keepHeldText(ctx, of('Hello?'), { contactId: cat.id })).toThrow('another phone');
    const { contactId } = keepHeldText(ctx, of('Hello?'), { firstName: 'Dee', lastName: 'Fox' });
    expect(heldTexts(ctx)).toEqual([]);
    expect(listMail(ctx, { contactId }).items[0]).toMatchObject({
      contactName: 'Dee Fox',
      unread: 2,
    });
    const eve = createContact(ctx, { email: 'eve@mail.example' });
    incoming(s, '+15550004444', 'It is Eve', 'u5');
    keepHeldText(ctx, heldTexts(ctx)[0]?.id ?? '', { contactId: eve.id });
    expect(listMail(ctx, { contactId: eve.id }).items).toHaveLength(1);
  });

  it('shows someone limited only their own, never unknown numbers', async () => {
    const s = setup();
    const { ctx, ann } = s;
    takeTextsIn(ctx);
    incoming(s, ann.phone, 'Hi', 'l1');
    incoming(s, '+15550001111', 'Who', 'l2');
    takeTextsIn(ctx);
    const kim = createUser(ctx, {
      name: 'Kim',
      email: 'kim@bloom.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    const limited = setUserAccess(ctx, kim.id, { sees: 'own', team: null });
    await seenBy(ctx, limited, (c) => {
      expect(listMail(c).items).toEqual([]);
      expect(heldTexts(c)).toEqual([]);
    });
  });
});

describe('pictures in texts', () => {
  const sid = `AC${'b'.repeat(32)}`;
  const at = (n: number) =>
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages/MM1/Media/ME${String(n)}`;

  it('collects what people send, checks it, and exports and erases it', async () => {
    const s = setup();
    const { ctx, t, ann } = s;
    const workspace = initWorkspace(tempDir('pictures'), { name: 'Bloom' });
    saveSmsAccount(ctx, {
      provider: 'twilio',
      accountSid: sid,
      authToken: 'f'.repeat(32),
      from: '+447700900000',
    });
    takeTextsIn(ctx);
    const params = {
      From: ann.phone ?? '',
      Body: '',
      MessageSid: 'MM1',
      NumMedia: '3',
      MediaUrl0: at(0),
      MediaUrl1: at(1),
      MediaUrl2: at(2),
    };
    const url = 'https://relay.example/s/x/sms';
    receiveTwilioSms(ctx, {
      url,
      body: new URLSearchParams(params).toString(),
      signature: twilioSignature('f'.repeat(32), url, params),
    });
    takeTextsIn(ctx);
    const id = listMail(ctx).items[0]?.id ?? '';
    expect(textDetails(ctx, id).files).toHaveLength(3);
    t.pictures.set(at(0), PNG);
    t.pictures.set(at(1), Buffer.from('<html>not a picture</html>'));
    expect(await collectTextFiles(ctx, workspace, { send: t.send })).toEqual({
      saved: 0,
      refused: 0,
    });
    expect(await collectTextFiles(ctx, workspace, t)).toEqual({ saved: 1, refused: 2 });
    const [first, second] = textDetails(ctx, id).files;
    expect(first).toMatchObject({ status: 'ready', name: 'picture-1.png', sizeBytes: PNG.length });
    expect(readTextFile(ctx, workspace, first?.id ?? '').bytes.equals(PNG)).toBe(true);
    expect(() => readTextFile(ctx, workspace, second?.id ?? '')).toThrow('not found');
    const exported = exportContactData(ctx, ann.id, workspace) as {
      textPictures: { data: string | null }[];
    };
    expect(exported.textPictures[0]?.data).toBe(PNG.toString('base64'));
    expect(() => eraseContact(ctx, ann.id, 'Ann')).toThrow('from the SAM app');
    eraseContact(ctx, ann.id, 'Ann', workspace);
    expect(readdirSync(workspace.path('files'))).toEqual([]);
    expect(suppressionReason(ctx, 'whatsapp', ann.phone ?? '')).toBe('manual');
  });

  it('sends one through the relay, after checking the relay can hand it out', async () => {
    const s = setup();
    const { ctx, t, ann } = s;
    const workspace = initWorkspace(tempDir('pictures'), { name: 'Bloom' });
    takeTextsIn(ctx);
    incoming(s, ann.phone, 'Show me', 'p1');
    takeTextsIn(ctx);
    const id = listMail(ctx).items[0]?.id ?? '';
    const picture = { name: 'rose.png', data: PNG.toString('base64') };
    await expect(replyToText(ctx, t, id, { body: 'Here', picture })).rejects.toThrow('SAM app');
    await expect(
      replyToText(
        ctx,
        t,
        id,
        { body: 'x', picture: { name: 'a.pdf', data: Buffer.from('%PDF-1').toString('base64') } },
        { workspace },
      ),
    ).rejects.toThrow('Only JPG, PNG and GIF');
    await expect(replyToText(ctx, t, id, { body: 'Here', picture }, { workspace })).rejects.toThrow(
      'connect your website relay first',
    );
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    let answer = new Response('no', { status: 404 });
    const asked: string[] = [];
    const doFetch = ((url: string, init?: RequestInit) => {
      asked.push(url);
      if (init?.method === 'PUT') return Promise.resolve(Response.json({ missing: [] }));
      return Promise.resolve(answer);
    }) as typeof fetch;
    const how = { workspace, fetch: doFetch };
    await expect(replyToText(ctx, t, id, { body: 'Here', picture }, how)).rejects.toThrow(
      'needs an update',
    );
    expect(t.sent).toEqual([]);
    answer = new Response('x', { headers: { 'Content-Type': 'image/png' } });
    await replyToText(ctx, t, id, { body: 'Here', picture }, how);
    expect(t.sent[0]?.mediaUrl).toMatch(/^https:\/\/relay\.example\/.*\/m\/[\w-]{43}$/);
    expect(asked).toContain(t.sent[0]?.mediaUrl);
    expect(textDetails(ctx, id).files).toMatchObject([{ name: 'rose.png', status: 'ready' }]);
    suppress(ctx, 'sms', '+440000', 'manual');
    ctx.db
      .prepare('UPDATE contacts SET archived_at = ? WHERE id = ?')
      .run(ctx.now().toISOString(), ann.id);
    answer = new Response('x', { headers: { 'Content-Type': 'image/png' } });
    await expect(replyToText(ctx, t, id, { body: 'Here', picture }, how)).rejects.toThrow(
      'archived',
    );
  });
});

it('merges and erases what hangs from a person', async () => {
  const s = setup();
  const { ctx, t, ann, bob } = s;
  const c = saveTextCampaign(ctx, { name: 'Both', via: 'sms', segmentId: s.list.id, body: 'Hi' });
  await startTextCampaign(ctx, t, c.id, s.owner);
  recordAge(ctx, bob.id, { minAge: 18, confirmed: true, words: 'Showed a passport' });
  mergeContacts(ctx, ann.id, bob.id);
  expect(isOldEnough(ctx, ann.id, 18)).toBe(true);
  expect(textCampaignResults(ctx, c.id).people).toBe(2);
  expect(exportContactData(ctx, ann.id)).toMatchObject({
    ageCheck: { min_age: 18 },
    textCampaigns: [{ name: 'Both', status: 'waiting' }],
  });
  noteSentText(ctx, await sendSms(ctx, t, { contactId: ann.id, text: 'Hello' }));
  expect(listMail(ctx).items[0]).toMatchObject({ status: 'done', channel: 'sms' });
  setMailStatus(ctx, listMail(ctx).items[0]?.id ?? '', 'open');
});

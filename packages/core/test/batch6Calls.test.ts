import { beforeEach, describe, expect, it } from 'vitest';
import { getSettings, saveSettings } from '../src/settings/settings.js';
import { suppress, unsubscribe } from '../src/channels/consent.js';
import type { SmsTransport } from '../src/channels/sms.js';
import { saveSmsAccount } from '../src/channels/smsAccount.js';
import { callBlocker, callChoice, listBlocker, saveCallChoice } from '../src/calls/callChoices.js';
import {
  deleteCallList,
  callLists,
  makeCallList,
  nextCall,
  skipOnList,
} from '../src/calls/callLists.js';
import { getCallNote, writeDownCall } from '../src/calls/callNotes.js';
import { callNumbers, callNumbersByPerson } from '../src/calls/callNumbers.js';
import { saveCallResult } from '../src/calls/callResult.js';
import {
  addMissedCall,
  getMissedCall,
  markCalledBack,
  messagesToTasks,
  missedCalls,
  missedFigures,
  takeMissedNotice,
  textBack,
  type NoticeMail,
} from '../src/calls/missedCalls.js';
import {
  callsToday,
  endCall,
  followCalls,
  getPhoneCall,
  ongoingCall,
  phoneCalls,
  settleCalls,
  soundsToWrite,
  startCall,
} from '../src/calls/phoneCalls.js';
import { dial, say, twiml } from '../src/calls/phoneLine.js';
import {
  checkIncoming,
  DEFAULT_MENU,
  menuFlow,
  openNow,
  phoneMenu,
  previewPhoneMenu,
  publishPhoneMenu,
  restorePhoneNumber,
  savePhoneMenu,
} from '../src/calls/phoneMenu.js';
import { dialNumber, numbersIn, refusedNumber } from '../src/calls/phoneNumbers.js';
import {
  numbersInExample,
  phoneSettings,
  removeMissedSender,
  saveMissedSender,
  saveOwnPhone,
  savePhoneSettings,
} from '../src/calls/phoneSettings.js';
import { talkSeconds } from '../src/calls/talkSeconds.js';
import { listSuggestions } from '../src/calls/suggestions.js';
import {
  addVoiceMessage,
  deleteVoiceMessage,
  findSpokenMessages,
  leaveMessage,
  voiceMessages,
} from '../src/calls/voiceMessages.js';
import { decideChange } from '../src/ai/pending.js';
import { getTask, setTaskDone } from '../src/crm/activities.js';
import { createContact, getContact, setContactArchived } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { contactTimeline } from '../src/events/events.js';
import { createSegment } from '../src/crm/segments.js';
import { createBookingPage } from '../src/service/booking.js';
import { fakeListener, shop } from './batch3Calls.helpers.js';
import { fakeLine, NUMBER, NUMBER_SID, twoSides } from './batch6Calls.fakes.js';

const MINE = '+447700900111';
const HOUR = 3_600_000;

let s: ReturnType<typeof shop>;
let phone: ReturnType<typeof fakeLine>;
beforeEach(() => {
  s = shop(); // Friday 4 December 2026, 09:00 in London.
  phone = fakeLine();
  savePhoneSettings(s.ctx, { country: 'GB' });
});

const connect = (twilio: object = {}) => {
  saveSmsAccount(s.ctx, {
    provider: 'twilio',
    accountSid: `AC${'a'.repeat(32)}`,
    authToken: 'b'.repeat(32),
    from: NUMBER,
  });
  savePhoneSettings(s.ctx, { twilio: { number: NUMBER, numberSid: NUMBER_SID, ...twilio } });
  saveOwnPhone(s.ctx, s.owner.id, '07700 900111');
};
const priya = (more: object = {}) =>
  createContact(s.ctx, { firstName: 'Priya', lastName: 'Shah', phone: '07700 900456', ...more });
const timeline = (contactId: string, type = 'call.logged') =>
  contactTimeline(s.ctx, contactId, { types: [type] })
    .items.map((e) => e.properties)
    .reverse();

describe('phone numbers', () => {
  it.each([
    ['07700 900456', 'GB', '+447700900456'],
    ['+44 (0)7700 900456', null, '+447700900456'],
    ['0044 7700 900456', null, '+447700900456'],
    ['(415) 555-2671', 'US', '+14155552671'],
    ['1 415 555 2671', 'US', '+14155552671'],
    ['555 2671', 'US', null],
    ['06 1234 5678', 'IT', '+390612345678'],
    ['07700 900456', null, null],
    ['nonsense', 'GB', null],
  ])('%s from %s is %s', (raw, country, number) => {
    expect(dialNumber(raw, country)).toBe(number);
  });

  it('refuses emergency, short and premium numbers, and says why', () => {
    for (const n of ['999', '112', '911', '101', '+44 999']) {
      expect(refusedNumber(n, 'GB')).toContain('emergency');
    }
    for (const n of [
      '0906 123 4567',
      '0871 123 4567',
      '070 1234 5678',
      '+1 900 555 1234',
      '+1 212 976 1234',
    ]) {
      expect(refusedNumber(n, 'GB')).toContain('premium');
    }
    expect(refusedNumber('07700 900456', null)).toContain('country code');
    expect(refusedNumber('123456789012345678', 'GB')).toContain('doesn’t look like');
    expect(refusedNumber('020 7946 0000', 'GB')).toBeNull();
    expect(refusedNumber('+353 1 555 1234', null)).toBeNull();
  });

  it('finds the numbers in an email, but no dates', () => {
    const found = numbersIn(
      'Missed call on 2026-12-04 09:12 from 07700 900456 to your line 020 7946 0000. Ref 12/11/2026.',
      'GB',
    );
    expect(found.map((f) => [f.number, f.before])).toEqual([
      ['+447700900456', '#-#-# #:# from'],
      ['+442079460000', 'to your line'],
    ]);
  });
});

describe('calling with your own phone', () => {
  it('saves the result, the note and the next task, and ticks off the missed call', () => {
    const c = priya();
    const m = addMissedCall(s.ctx, { contactId: c.id });
    s.ctx.advance(90 * 60_000);
    const { task } = saveCallResult(s.ctx, {
      contactId: c.id,
      outcome: 'connected',
      note: 'Wants twenty boxes',
      minutes: 4,
      task: { title: 'Send the quote', dueAt: '2026-12-07T12:00:00.000Z' },
    });
    expect(task).toMatchObject({ title: 'Send the quote', contactId: c.id, ownerId: s.owner.id });
    expect(timeline(c.id)).toEqual([
      expect.objectContaining({ outcome: 'connected', notes: 'Wants twenty boxes', minutes: 4 }),
    ]);
    expect(missedCalls(s.ctx)).toEqual([]);
    expect(getTask(s.ctx, m.taskId ?? '').status).toBe('done');
    expect(missedFigures(s.ctx)).toMatchObject({ missed: 1, calledBack: 1, averageMinutes: 90 });
  });

  it('keeps them waiting when nobody answered, and refuses an unknown call', () => {
    const c = priya();
    addMissedCall(s.ctx, { contactId: c.id });
    expect(saveCallResult(s.ctx, { contactId: c.id, outcome: 'no answer' }).task).toBeNull();
    expect(missedCalls(s.ctx)).toHaveLength(1);
    expect(() => saveCallResult(s.ctx, { contactId: c.id, outcome: 'busy', callId: 'x' })).toThrow(
      /not found/,
    );
    expect(() => saveCallResult(s.ctx, { contactId: c.id, outcome: 'sold' })).toThrow();
  });
});

describe('missed calls', () => {
  it('makes a contact and a task due in working time, longest wait first', () => {
    saveSettings(s.ctx, { businessHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } });
    s.ctx.advance(7.5 * HOUR); // Friday 16:30.
    const first = addMissedCall(s.ctx, {
      phone: '07700 900456',
      name: 'Priya',
      note: 'About boxes',
    });
    expect(first).toMatchObject({ number: '+447700900456', name: 'Priya', times: 1 });
    expect(first.dueAt).toBe('2026-12-07T09:30:00.000Z'); // Half an hour today, the rest on Monday.
    const task = getTask(s.ctx, first.taskId ?? '');
    expect(task.title).toBe('Call back Priya');
    expect(task.details).toContain('About boxes');
    const other = addMissedCall(s.ctx, { phone: '020 7946 0999', at: '2026-12-04T10:00:00.000Z' });
    expect(missedCalls(s.ctx).map((m) => m.id)).toEqual([other.id, first.id]);
    // The same number again counts on the same line, without a second task.
    s.ctx.advance(60_000);
    expect(addMissedCall(s.ctx, { phone: '+44 7700 900456' })).toMatchObject({
      id: first.id,
      times: 2,
      taskId: first.taskId,
    });
    expect(timeline(first.contactId ?? '', 'call.missed')).toHaveLength(1);
  });

  it('finds the contact however the number was written', () => {
    const c = createContact(s.ctx, { firstName: 'Ann', phone: '+44 7700 900789' });
    expect(addMissedCall(s.ctx, { phone: '07700 900789' }).contactId).toBe(c.id);
  });

  it('counts a logged call and a ticked task as called back too', () => {
    const c = priya();
    const m = addMissedCall(s.ctx, { contactId: c.id });
    s.ctx.advance(HOUR);
    setTaskDone(s.ctx, m.taskId ?? '', true);
    expect(getMissedCall(s.ctx, m.id).calledBackAt).toBe('2026-12-04T10:00:00.000Z');
    const n = addMissedCall(s.ctx, { phone: '020 7946 0999' });
    expect(markCalledBack(s.ctx, n.id).calledBackAt).not.toBeNull();
    expect(markCalledBack(s.ctx, n.id).calledBackAt).not.toBeNull();
    expect(missedCalls(s.ctx)).toEqual([]);
  });

  it('says what is wrong with what was typed', () => {
    expect(() => addMissedCall(s.ctx, {})).toThrow(/number that called/);
    expect(() => addMissedCall(s.ctx, { phone: '999' })).toThrow(/emergency/);
    expect(() =>
      addMissedCall(s.ctx, { phone: '07700 900456', at: '2026-12-05T10:00:00.000Z' }),
    ).toThrow(/has passed/);
    saveOwnPhone(s.ctx, s.owner.id, MINE);
    expect(() => addMissedCall(s.ctx, { phone: MINE })).toThrow(/your team/);
    expect(() => getMissedCall(s.ctx, 'x')).toThrow();
  });

  it('calls someone back who was erased, without saving them again', () => {
    const c = priya();
    eraseContact(s.ctx, c.id, 'Priya Shah');
    const m = addMissedCall(s.ctx, { phone: '07700 900456' });
    // Their number was kept as it was typed then, so only the very same form is known.
    expect(m.number).toBe('+447700900456');
  });
});

describe('emails about missed calls', () => {
  const mail = (more: Partial<NoticeMail> = {}): NoticeMail => ({
    id: 'one',
    from: 'Calls@Phones.example',
    subject: 'You missed a call',
    text: 'Your number: 020 7946 0000\nCaller: 07700 900456\nTime: 09:00',
    at: new Date('2026-12-04T08:55:00.000Z'),
    checked: true,
    sound: null,
    ...more,
  });

  it('takes the number from where the owner pointed, once for each email', () => {
    const found = numbersInExample(s.ctx, `${mail().subject}\n${mail().text}`);
    expect(found.map((f) => f.number)).toEqual(['+442079460000', '+447700900456']);
    saveMissedSender(s.ctx, { address: 'calls@phones.example', before: found[1]?.before ?? null });
    const m = takeMissedNotice(s.ctx, s.workspace, mail());
    expect(m).toMatchObject({
      number: '+447700900456',
      source: 'email',
      cameAt: '2026-12-04T08:55:00.000Z',
      remark: null,
    });
    expect(takeMissedNotice(s.ctx, s.workspace, mail())).toBeNull();
    expect(missedCalls(s.ctx)).toHaveLength(1);
    expect(removeMissedSender(s.ctx, 'calls@phones.example').senders).toEqual([]);
  });

  it('needs no pointing when there is one number, and never loses a call without one', () => {
    saveMissedSender(s.ctx, { address: 'calls@phones.example' });
    expect(
      takeMissedNotice(s.ctx, s.workspace, mail({ text: 'From +44 7700 900456', checked: false })),
    ).toMatchObject({
      number: '+447700900456',
      remark: expect.stringContaining('could not check') as string,
    });
    const none = takeMissedNotice(s.ctx, s.workspace, mail({ id: 'two' }));
    expect(none).toMatchObject({ number: null, contactId: null });
    expect(getTask(s.ctx, none?.taskId ?? '').title).toBe('Look at a missed call');
  });

  it('keeps the voicemail that comes with it, and proposes the booking they ask for', async () => {
    const c = priya({ email: 'priya@bakery.example' });
    createBookingPage(s.ctx, {
      title: 'A visit',
      slug: 'visit',
      durationMinutes: 30,
      noticeMinutes: 0,
    });
    saveMissedSender(s.ctx, { address: 'calls@phones.example' });
    const m = takeMissedNotice(
      s.ctx,
      s.workspace,
      mail({
        text: 'From 07700 900456',
        sound: { name: 'message.wav', bytes: Buffer.from('sound') },
      }),
    );
    expect(getCallNote(s.ctx, m?.noteId ?? '')).toMatchObject({ contactId: c.id, kind: 'call' });
    // The voicemail itself is no call that was made.
    expect(timeline(c.id)).toEqual([]);
    const [id = ''] = soundsToWrite(s.ctx);
    await writeDownCall(
      s.ctx,
      s.workspace,
      fakeListener('Hi, it is Priya. Can you come on Monday at 10 am? Thanks.'),
      id,
    );
    expect(soundsToWrite(s.ctx)).toEqual([]);
    expect(messagesToTasks(s.ctx)).toHaveLength(1);
    expect(messagesToTasks(s.ctx)).toEqual([]);
    expect(getTask(s.ctx, m?.taskId ?? '').details).toContain('come on Monday at 10 am');
    const [change] = listSuggestions(s.ctx, { noteId: id }).items;
    expect(change?.summary).toMatch(/Book A visit for Priya Shah, .*7/);
    expect(s.ctx.db.prepare('SELECT count(*) FROM bookings').pluck().get()).toBe(0);
    decideChange(s.ctx, s.registry, change?.id ?? '', { approve: true, by: s.owner });
    expect(s.ctx.db.prepare('SELECT starts_at FROM bookings').pluck().all()).toEqual([
      '2026-12-07T10:00:00.000Z',
    ]);
  });

  it('refuses the business’s own address and nonsense', () => {
    expect(() => saveMissedSender(s.ctx, { address: 'hello@bloom.example' })).toThrow(/your own/);
    expect(() => saveMissedSender(s.ctx, { address: 'phones' })).toThrow(/email address/);
  });
});

describe('who may be called', () => {
  it('lets a no win, and keeps what someone agreed to with its words', () => {
    const c = priya();
    expect(callBlocker(s.ctx, c)).toBeNull();
    saveCallChoice(s.ctx, c.id, { doNotCall: true });
    expect(callBlocker(s.ctx, c)).toContain('asked not to be called');
    saveCallChoice(s.ctx, c.id, {
      doNotCall: false,
      agreed: { words: 'You may leave me offers by voicemail', how: 'On the phone' },
    });
    expect(callChoice(s.ctx, c.id)).toMatchObject({
      doNotCall: false,
      agreed: { how: 'On the phone' },
    });
    expect(saveCallChoice(s.ctx, c.id, { agreed: null }).agreed).toBeNull();
    suppress(s.ctx, 'sms', c.phone ?? '', 'unsubscribed');
    expect(callBlocker(s.ctx, c)).toBeNull();
    expect(listBlocker(s.ctx, c)).toContain('STOP');
    expect(callBlocker(s.ctx, createContact(s.ctx, { firstName: 'No phone' }))).toContain(
      'no phone',
    );
    setContactArchived(s.ctx, c.id, true);
    expect(callBlocker(s.ctx, getContact(s.ctx, c.id))).toContain('archived');
  });

  it('keeps a no when two records of one person become one, and shows and erases it all', () => {
    const a = priya({ email: 'a@x.example' });
    const b = createContact(s.ctx, { firstName: 'Priya', phone: '020 7946 0999' });
    saveCallChoice(s.ctx, b.id, { doNotCall: true });
    saveCallChoice(s.ctx, a.id, { agreed: { words: 'Offers are fine by me', how: 'By email' } });
    addMissedCall(s.ctx, { contactId: b.id });
    const list = makeCallList(s.ctx, { name: 'All', contactIds: [a.id, b.id] });
    mergeContacts(s.ctx, a.id, b.id);
    expect(callChoice(s.ctx, a.id)).toMatchObject({ doNotCall: true, agreed: { how: 'By email' } });
    expect(callLists(s.ctx)).toEqual([expect.objectContaining({ id: list.id, people: 1 })]);
    expect(exportContactData(s.ctx, a.id)).toMatchObject({
      missedCalls: [expect.objectContaining({ contact_id: a.id })],
      callChoices: expect.objectContaining({ do_not_call: 1 }) as unknown,
      callLists: [expect.objectContaining({ name: 'All' })],
      calls: [],
    });
    eraseContact(s.ctx, a.id, 'a@x.example');
    for (const t of ['missed_calls', 'call_choices', 'dial_people']) {
      expect(s.ctx.db.prepare(`SELECT count(*) FROM ${t}`).pluck().get()).toBe(0);
    }
  });
});

describe('a call list', () => {
  it('goes one by one, leaving out who may not be called now, with the reason', () => {
    const [a, no, stop, short, india, us] = [
      ['Ann', '07700 900001'],
      ['Nora', '07700 900002'],
      ['Stan', '07700 900003'],
      ['Shorty', '0906 123 4567'],
      ['Indra', '+91 98765 43210'],
      ['Uma', '+1 415 555 2671'],
    ].map(([firstName = '', p = '']) => createContact(s.ctx, { firstName, phone: p }));
    if (!a || !no || !stop || !short || !india || !us) throw new Error('six people');
    saveCallChoice(s.ctx, no.id, { doNotCall: true });
    unsubscribe(s.ctx, stop.id, 'sms', 'replied STOP');
    s.ctx.advance(5 * HOUR); // 14:00 here, 19:30 in India.
    const list = makeCallList(s.ctx, {
      name: 'December',
      contactIds: [no.id, stop.id, short.id, india.id, a.id, us.id],
    });
    const first = nextCall(s.ctx, list.id);
    expect(first.next).toMatchObject({ contact: { id: a.id }, clock: '14:00', clockKnown: true });
    expect(first.left.map((l) => [l.name, l.later])).toEqual([
      ['Nora', false],
      ['Stan', false],
      ['Shorty', false],
      ['Indra', true],
    ]);
    expect(first.left[3]?.reason).toContain('19:30');
    saveCallResult(s.ctx, { contactId: a.id, outcome: 'no answer', listId: list.id });
    const second = nextCall(s.ctx, list.id);
    expect(second.list.done).toBe(1);
    // Two countries share +1, and one of them has many times of day.
    expect(second.next).toMatchObject({ contact: { id: us.id }, clockKnown: false });
    expect(skipOnList(s.ctx, list.id, us.id).next).toBeNull();
    // Called just now: not again from another list either.
    const again = makeCallList(s.ctx, { name: 'Again', contactIds: [a.id] });
    expect(nextCall(s.ctx, again.id)).toMatchObject({
      next: null,
      left: [{ reason: 'Called in the last few days', later: true }],
    });
    s.ctx.advance(3 * 24 * HOUR + 1); // Monday, 14:00.
    expect(nextCall(s.ctx, again.id).next?.contact.id).toBe(a.id);
    s.ctx.advance(5 * HOUR);
    expect(nextCall(s.ctx, again.id).left[0]?.reason).toContain('19:00');
    deleteCallList(s.ctx, again.id);
    expect(() => nextCall(s.ctx, again.id)).toThrow(/not found/);
  });

  it('is made from a saved list, and is never empty', () => {
    priya({ country: 'United Kingdom' });
    const segment = createSegment(s.ctx, {
      name: 'Everyone',
      filter: { field: 'firstName', op: 'is_not_empty' },
    });
    const list = makeCallList(s.ctx, { name: 'All', segmentId: segment.id });
    expect(list.people).toBe(1);
    expect(nextCall(s.ctx, list.id).next?.clockKnown).toBe(true);
    expect(() => makeCallList(s.ctx, { name: 'None' })).toThrow(/at least one/);
  });
});

describe('settings', () => {
  it('keeps the free part apart from Twilio, which needs the account', () => {
    expect(phoneSettings(s.ctx)).toMatchObject({
      country: 'GB',
      twilio: null,
      callBackMinutes: 60,
    });
    expect(() =>
      savePhoneSettings(s.ctx, { twilio: { number: NUMBER, numberSid: NUMBER_SID } }),
    ).toThrow(/Connect your Twilio/);
    connect();
    expect(phoneSettings(s.ctx).twilio).toMatchObject({
      record: false,
      watchMissed: false,
      text: { on: false },
      dailyLimit: 50,
    });
    savePhoneSettings(s.ctx, { twilio: { record: true } });
    expect(phoneSettings(s.ctx).twilio).toMatchObject({ record: true, number: NUMBER });
    expect(() => savePhoneSettings(s.ctx, { twilio: { notice: 'Hi' } })).toThrow(/recorded/);
    expect(() => savePhoneSettings(s.ctx, { hours: { from: '18:00', until: '09:00' } })).toThrow(
      /later/,
    );
    expect(savePhoneSettings(s.ctx, { twilio: null }).twilio).toBeNull();
    expect(() => saveOwnPhone(s.ctx, s.owner.id, 'abc')).toThrow(/own number/);
    expect(saveOwnPhone(s.ctx, s.owner.id, ' ')).toBeNull();
  });
});

describe('calling through Twilio', () => {
  it('rings our own phone first, then them, and logs length and cost', async () => {
    connect();
    const c = priya();
    const call = await startCall(s.ctx, phone.line, s.owner.id, c.id);
    const leg = phone.last();
    expect(leg).toMatchObject({ to: MINE, from: NUMBER });
    expect(leg.twiml).toContain('<Number>+447700900456</Number>');
    expect(leg.twiml).not.toContain('Recording');
    expect(call.status).toBe('ringing_you');
    await expect(startCall(s.ctx, phone.line, s.owner.id, c.id)).rejects.toThrow(/going on/);
    leg.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    const theirs = phone.add({ parent: leg.sid, to: c.phone ?? '', status: 'ringing' });
    await followCalls(s.ctx, phone.line);
    expect(ongoingCall(s.ctx, s.owner.id)?.status).toBe('ringing_them');
    const them = phone.calls.get(theirs);
    if (them === undefined) throw new Error('no call');
    them.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    expect(getPhoneCall(s.ctx, call.id).status).toBe('talking');
    expect(() =>
      saveCallResult(s.ctx, { contactId: c.id, outcome: 'connected', callId: call.id }),
    ).toThrow(/still going on/);
    s.ctx.advance(125_000);
    Object.assign(them, { status: 'completed', seconds: 125 });
    await followCalls(s.ctx, phone.line); // Our own side ends a moment later.
    expect(getPhoneCall(s.ctx, call.id).status).toBe('talking');
    leg.status = 'completed';
    await followCalls(s.ctx, phone.line);
    expect(getPhoneCall(s.ctx, call.id)).toMatchObject({
      status: 'ended',
      outcome: 'connected',
      seconds: 125,
      costMicros: null,
    });
    // The price comes later.
    await settleCalls(s.ctx, phone.line, s.workspace);
    Object.assign(leg, { costMicros: 14_000, currency: 'USD' });
    Object.assign(them, { costMicros: 22_000, currency: 'USD' });
    s.ctx.advance(31_000);
    await settleCalls(s.ctx, phone.line, s.workspace);
    expect(timeline(c.id)).toEqual([
      expect.objectContaining({
        outcome: 'connected',
        minutes: 2,
        seconds: 125,
        costMicros: 36_000,
        currency: 'USD',
        by: 'Sam',
      }),
    ]);
    const asked = phone.asked.length;
    await followCalls(s.ctx, phone.line);
    await settleCalls(s.ctx, phone.line, s.workspace);
    expect(phone.asked).toHaveLength(asked); // Nothing goes on: nothing is asked.
    saveCallResult(s.ctx, {
      contactId: c.id,
      outcome: 'connected',
      note: 'All good',
      callId: call.id,
    });
    expect(timeline(c.id)).toEqual([
      expect.objectContaining({ notes: 'All good', costMicros: 36_000 }),
    ]);
    expect(phoneCalls(s.ctx, { contactId: c.id })).toHaveLength(1);
  });

  it('calls nobody when our own phone is not answered', async () => {
    connect();
    const c = priya();
    const call = await startCall(s.ctx, phone.line, s.owner.id, c.id);
    phone.last().status = 'no-answer';
    await followCalls(s.ctx, phone.line);
    expect(getPhoneCall(s.ctx, call.id)).toMatchObject({ status: 'ended', outcome: null });
    expect(getPhoneCall(s.ctx, call.id).problem).toContain('nobody was called');
    expect(timeline(c.id)).toEqual([]);
    expect(phone.asked.filter((a) => a.startsWith('call '))).toEqual([`call ${MINE}`]);
  });

  it('refuses blocked, premium and own numbers, and stops at the day’s limit', async () => {
    connect({ dailyLimit: 1 });
    const c = priya();
    saveCallChoice(s.ctx, c.id, { doNotCall: true });
    const go = (id: string) => startCall(s.ctx, phone.line, s.owner.id, id);
    await expect(go(c.id)).rejects.toThrow(/asked not to be called/);
    saveCallChoice(s.ctx, c.id, { doNotCall: false });
    await expect(go(createContact(s.ctx, { phone: '0906 123 4567' }).id)).rejects.toThrow(
      /premium/,
    );
    await expect(go(createContact(s.ctx, { phone: MINE }).id)).rejects.toThrow(/own number/);
    saveOwnPhone(s.ctx, s.owner.id, '');
    await expect(go(c.id)).rejects.toThrow(/own phone number first/);
    saveOwnPhone(s.ctx, s.owner.id, MINE);
    expect(phone.calls.size).toBe(0);
    await go(c.id);
    phone.last().status = 'busy';
    await followCalls(s.ctx, phone.line);
    expect(callsToday(s.ctx)).toBe(1);
    await expect(go(c.id)).rejects.toThrow(/limit of 1 calls/);
    s.ctx.advance(24 * HOUR);
    await expect(go(c.id)).resolves.toBeTruthy();
  });

  it('says what Twilio said when the call can’t be placed', async () => {
    connect();
    const c = priya();
    phone.line.call = () =>
      Promise.reject(new Error('Trial accounts can only call checked numbers'));
    await expect(startCall(s.ctx, phone.line, s.owner.id, c.id)).rejects.toThrow(/Trial accounts/);
    expect(phoneCalls(s.ctx)[0]).toMatchObject({
      status: 'ended',
      problem: expect.stringContaining('Trial') as string,
    });
    expect(ongoingCall(s.ctx, s.owner.id)).toBeNull();
  });

  it('gives up on a call it can no longer follow', async () => {
    connect();
    const call = await startCall(s.ctx, phone.line, s.owner.id, priya().id);
    phone.calls.clear();
    await expect(followCalls(s.ctx, phone.line)).rejects.toThrow(/does not know/);
    expect(getPhoneCall(s.ctx, call.id).status).toBe('ringing_you');
    s.ctx.advance(6 * HOUR);
    await expect(followCalls(s.ctx, phone.line)).rejects.toThrow();
    expect(getPhoneCall(s.ctx, call.id).status).toBe('ended');
    s.ctx.db.prepare("UPDATE phone_calls SET status = 'ringing_you', sid = NULL").run();
    await followCalls(s.ctx, phone.line);
    expect(getPhoneCall(s.ctx, call.id).problem).toBe('The call was not placed.');
  });

  it('keeps words out of the instructions', () => {
    expect(twiml(say('A & B </Say><Dial>+1</Dial>'), dial('+44"', '<'))).toBe(
      '<Response><Say>A &amp; B &lt;/Say&gt;&lt;Dial&gt;+1&lt;/Dial&gt;</Say>' +
        '<Dial callerId="&lt;" answerOnBridge="true"><Number>+44&quot;</Number></Dial></Response>',
    );
  });
});

describe('recording a call', () => {
  const recorded = async (settings: object = {}) => {
    connect({ record: true, ...settings });
    const c = priya();
    const call = await startCall(s.ctx, phone.line, s.owner.id, c.id);
    const ours = phone.last();
    return { c, call, ours };
  };

  it('plays the notice to both before the recording starts, then keeps notes and deletes it there', async () => {
    const { c, call, ours } = await recorded();
    expect(ours.twiml).toMatch(/<Say>Hello\. This call is recorded.*<Conference/);
    expect(ours.twiml).not.toContain('<Recording');
    ours.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    const theirs = phone.last();
    expect(theirs.to).toBe('+447700900456');
    expect(theirs.twiml.indexOf('This call is recorded')).toBeGreaterThan(0);
    expect(theirs.twiml.indexOf('This call is recorded')).toBeLessThan(
      theirs.twiml.indexOf('<Recording'),
    );
    expect(theirs.twiml.indexOf('<Recording')).toBeLessThan(theirs.twiml.indexOf('<Conference'));
    theirs.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    Object.assign(theirs, { status: 'completed', seconds: 60, costMicros: 1, currency: 'USD' });
    Object.assign(ours, { costMicros: 1, currency: 'USD' });
    await followCalls(s.ctx, phone.line);
    expect(phone.asked).toContain(`end ${MINE}`);
    expect(getPhoneCall(s.ctx, call.id)).toMatchObject({ status: 'ended', recording: 'waiting' });
    await settleCalls(s.ctx, phone.line, s.workspace); // Not ready yet.
    phone.recordings.set(theirs.sid, ['RE1']);
    s.ctx.advance(31_000);
    await settleCalls(s.ctx, phone.line, s.workspace);
    expect(getPhoneCall(s.ctx, call.id).noteId).toBeNull();
    phone.sounds.set('RE1', Buffer.from('sound'));
    phone.line.sides = () =>
      Promise.resolve(
        (async function* () {
          await Promise.resolve();
          yield twoSides([0, 9000, 9000, 0], [9000, 0, 0, 0]);
        })(),
      );
    s.ctx.advance(61_000);
    await settleCalls(s.ctx, phone.line, s.workspace);
    const done = getPhoneCall(s.ctx, call.id);
    expect(done).toMatchObject({ recording: 'removed', theirSeconds: 2, ourSeconds: 1 });
    expect(phone.deleted).toEqual(['RE1']);
    expect(s.ctx.db.prepare('SELECT notice FROM phone_calls').pluck().get()).toContain('recorded');
    // One line on the timeline, with the notes.
    expect(timeline(c.id)).toEqual([
      expect.objectContaining({ callNoteId: done.noteId, recorded: true }),
    ]);
    savePhoneSettings(s.ctx, { topics: ['price', 'delivery'] });
    const id = done.noteId ?? '';
    expect(callNumbers(s.ctx, id)).toBeNull();
    await writeDownCall(
      s.ctx,
      s.workspace,
      fakeListener('What is the price? The price is ten.'),
      id,
    );
    expect(callNumbers(s.ctx, id)).toEqual({
      words: 8,
      questions: 1,
      topics: [{ topic: 'price', count: 2 }],
      ourSeconds: 1,
      theirSeconds: 2,
    });
    expect(callNumbersByPerson(s.ctx)).toEqual([
      expect.objectContaining({ name: 'Sam', calls: 1, questions: 1, ourSeconds: 1 }),
    ]);
    expect(getCallNote(s.ctx, id).sound).toBeNull();
  });

  it('keeps it at Twilio and on this Mac when the owner chose that', async () => {
    const { call, ours } = await recorded({ removeAtTwilio: false, keepSound: true });
    ours.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    const theirs = phone.last();
    Object.assign(theirs, { status: 'completed', seconds: 5, costMicros: 1 });
    Object.assign(ours, { costMicros: 1 });
    phone.recordings.set(theirs.sid, ['RE1']);
    phone.sounds.set('RE1', Buffer.from('sound'));
    phone.line.sides = () => Promise.reject(new Error('gone'));
    await followCalls(s.ctx, phone.line);
    await settleCalls(s.ctx, phone.line, s.workspace);
    expect(phone.deleted).toEqual([]);
    const { recording, noteId, ourSeconds } = getPhoneCall(s.ctx, call.id);
    expect([recording, ourSeconds]).toEqual(['saved', null]);
    expect(getCallNote(s.ctx, noteId ?? '').sound?.keep).toBe(true);
  });

  it('stops looking after a few days', async () => {
    const { call, ours } = await recorded();
    ours.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    Object.assign(phone.last(), { status: 'completed', seconds: 5 });
    await followCalls(s.ctx, phone.line);
    phone.line.recordings = () => Promise.reject(new Error('Twilio is away'));
    for (let i = 0; i < 9; i++) {
      await settleCalls(s.ctx, phone.line, s.workspace).catch(() => undefined);
      s.ctx.advance(24 * HOUR);
    }
    expect(getPhoneCall(s.ctx, call.id).recording).toBe('missing');
  });

  it('never rings them a second time when Twilio’s answer is lost', async () => {
    const { call, ours } = await recorded();
    ours.status = 'in-progress';
    const { call: ring } = phone.line;
    phone.line.call = async (c) => {
      await ring(c);
      throw new Error('Twilio took too long to answer');
    };
    await followCalls(s.ctx, phone.line);
    await followCalls(s.ctx, phone.line);
    expect(phone.calls.size).toBe(2);
    expect(ours.status).toBe('completed');
    expect(getPhoneCall(s.ctx, call.id)).toMatchObject({
      status: 'ended',
      problem: 'Twilio took too long to answer',
    });
  });

  it('lets nobody wait alone in the call', async () => {
    const { call, ours } = await recorded();
    ours.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    phone.last().status = 'no-answer';
    await followCalls(s.ctx, phone.line);
    expect(ours.twiml).toContain('did not answer');
    expect(getPhoneCall(s.ctx, call.id)).toMatchObject({ outcome: 'no answer', recording: 'none' });
    // We hang up while theirs still rings: it stops ringing.
    const again = await startCall(s.ctx, phone.line, s.owner.id, call.contactId);
    const mine = phone.last();
    mine.status = 'in-progress';
    await followCalls(s.ctx, phone.line);
    const theirs = phone.last();
    theirs.status = 'ringing';
    await expect(endCall(s.ctx, phone.line, 'someone else', again.id)).rejects.toThrow(/not found/);
    mine.status = 'completed';
    await followCalls(s.ctx, phone.line);
    expect(theirs.status).toBe('canceled');
    await expect(endCall(s.ctx, phone.line, s.owner.id, again.id)).rejects.toThrow(/has ended/);
    const third = await startCall(s.ctx, phone.line, s.owner.id, call.contactId);
    await endCall(s.ctx, phone.line, s.owner.id, third.id);
    expect(phone.last().status).toBe('canceled');
  });
});

describe('how long each side spoke', () => {
  const read = (...parts: Buffer[]) =>
    talkSeconds(
      (async function* () {
        await Promise.resolve();
        yield* parts;
      })(),
    );
  it('measures the two sides apart, however the file arrives', async () => {
    const file = twoSides([0, 8000, 8000, 8000, 0], [5000, 0, 0, 0, 0]);
    expect(await read(file)).toEqual({ first: 3, second: 1 });
    expect(
      await read(
        file.subarray(0, 7),
        file.subarray(7, 41),
        file.subarray(41, 1001),
        file.subarray(1001),
      ),
    ).toEqual({ first: 3, second: 1 });
  });
  it('knows a file that isn’t one', async () => {
    expect(await read(Buffer.from('ID3 this is something else'))).toBeNull();
    expect(await read(Buffer.from('RIFF'))).toBeNull();
    const mono = twoSides([1], [1]);
    mono.writeUInt16LE(1, 22);
    expect(await read(mono)).toBeNull();
    expect(await read(twoSides([], []))).toEqual({ first: 0, second: 0 });
  });
});

describe('leaving a voicemail', () => {
  const talking = async () => {
    connect();
    const c = priya();
    const call = await startCall(s.ctx, phone.line, s.owner.id, c.id);
    const ours = phone.last();
    ours.status = 'in-progress';
    phone.add({ parent: ours.sid, to: c.phone ?? '', status: 'in-progress' });
    return { c, call, ours, theirs: phone.last() };
  };

  it('plays the person’s own recording in the call they made, once', async () => {
    const { c, call, theirs, ours } = await talking();
    const message = await addVoiceMessage(s.ctx, phone.line, s.owner.id, {
      name: 'Please call me',
      marketing: false,
    });
    const spoken = phone.last();
    expect(spoken.to).toBe(MINE);
    expect(message.ready).toBe(false);
    const leave = () => leaveMessage(s.ctx, phone.line, s.owner.id, call.id, message.id);
    await expect(leave()).rejects.toThrow(/voicemail has answered/);
    await followCalls(s.ctx, phone.line);
    await expect(leave()).rejects.toThrow(/not there yet/);
    await findSpokenMessages(s.ctx, phone.line);
    spoken.status = 'completed';
    await findSpokenMessages(s.ctx, phone.line);
    phone.recordings.set(spoken.sid, ['RE7']);
    await findSpokenMessages(s.ctx, phone.line);
    expect(voiceMessages(s.ctx)[0]?.ready).toBe(true);
    await expect(leaveMessage(s.ctx, phone.line, 'other', call.id, message.id)).rejects.toThrow(
      /not found/,
    );
    await leave();
    expect(theirs.twiml).toBe(
      '<Response><Play>https://api.twilio.com/RE7.mp3</Play><Hangup/></Response>',
    );
    await expect(leave()).rejects.toThrow(/left already/);
    theirs.status = 'completed';
    theirs.seconds = 20;
    ours.status = 'completed';
    await followCalls(s.ctx, phone.line);
    expect(timeline(c.id)[0]?.outcome).toBe('left voicemail');
    await deleteVoiceMessage(s.ctx, phone.line, message.id);
    expect(phone.deleted).toEqual(['RE7']);
    expect(voiceMessages(s.ctx)).toEqual([]);
  });

  it('needs their saved agreement for a computer’s voice and for adverts', async () => {
    const { c, call, theirs } = await talking();
    await followCalls(s.ctx, phone.line);
    const typed = await addVoiceMessage(s.ctx, phone.line, s.owner.id, {
      name: 'Typed',
      words: 'Hello, please call us back about your order.',
      marketing: false,
    });
    const advert = await addVoiceMessage(s.ctx, phone.line, s.owner.id, {
      name: 'Offer',
      words: 'Twenty percent off all boxes this week.',
      marketing: true,
    });
    const leave = (id: string) => leaveMessage(s.ctx, phone.line, s.owner.id, call.id, id);
    await expect(leave(typed.id)).rejects.toThrow(/computer’s voice/);
    await expect(leave(advert.id)).rejects.toThrow(/advertises/);
    saveCallChoice(s.ctx, c.id, {
      agreed: { words: 'Messages and offers are fine', how: 'By email' },
    });
    saveCallChoice(s.ctx, c.id, { doNotCall: true });
    await expect(leave(advert.id)).rejects.toThrow(/asked not to be called/);
    saveCallChoice(s.ctx, c.id, { doNotCall: false });
    await leave(advert.id);
    expect(theirs.twiml).toContain('Twenty percent off');
    await expect(leave('nothing')).rejects.toThrow(/not found/);
  });
});

describe('calls to the business number', () => {
  const texted: { to: string; text: string }[] = [];
  const sms: SmsTransport = {
    send: (m) => {
      texted.push({ to: m.to, text: m.text });
      return Promise.resolve({ providerMessageId: 'SM1' });
    },
  };
  beforeEach(() => {
    texted.length = 0;
  });
  const ring = (from: string, more: object = {}) =>
    phone.add({
      from,
      to: NUMBER,
      status: 'completed',
      startedAt: s.ctx.now().toISOString(),
      seconds: 9,
      ...more,
    });
  const look = () => checkIncoming(s.ctx, phone.line, s.workspace);

  it('lists what nobody answered, once, and takes an answered call as called back', async () => {
    connect({ watchMissed: true });
    ring('+447700900456');
    ring('anonymous');
    const answered = ring('+447700900777');
    phone.add({ parent: answered, status: 'completed', seconds: 30 });
    ring('+447700900888', { status: 'in-progress' });
    await look();
    await look();
    expect(missedCalls(s.ctx).map((m) => m.number)).toEqual(['+447700900456', null]);
    s.ctx.advance(HOUR);
    const back = ring('+447700900456');
    phone.add({ parent: back, status: 'completed', seconds: 30 });
    await look();
    expect(missedCalls(s.ctx).map((m) => m.number)).toEqual([null]);
    expect(missedFigures(s.ctx)).toMatchObject({ missed: 2, calledBack: 1, averageMinutes: 60 });
  });

  it('does not look before it is switched on, nor at calls from before', async () => {
    connect();
    ring('+447700900456');
    await look();
    expect(phone.asked).toEqual([]);
    s.ctx.advance(60_000);
    savePhoneSettings(s.ctx, { twilio: { watchMissed: true } });
    await look();
    expect(missedCalls(s.ctx)).toEqual([]);
  });

  it('fetches the message they left, waiting until it is ready', async () => {
    connect({ watchMissed: true });
    const sid = ring('+447700900456');
    phone.recordings.set(sid, ['RE3']);
    await look();
    expect(missedCalls(s.ctx)).toEqual([]);
    phone.sounds.set('RE3', Buffer.from('sound'));
    await look();
    expect(missedCalls(s.ctx)[0]?.noteId).not.toBeNull();
    expect(phone.deleted).toEqual(['RE3']);
  });

  it('texts back once a day, only when switched on, in hours, and never after a no', async () => {
    connect({ watchMissed: true });
    ring('+447700900456');
    await look();
    expect(await textBack(s.ctx, sms)).toBe(0);
    savePhoneSettings(s.ctx, {
      twilio: { text: { on: true, words: 'Sorry we missed you.', from: '09:00', until: '18:00' } },
    });
    expect(await textBack(s.ctx, sms)).toBe(1);
    expect(texted).toEqual([{ to: '+447700900456', text: 'Sorry we missed you.' }]);
    const [m] = missedCalls(s.ctx);
    markCalledBack(s.ctx, m?.id ?? '');
    s.ctx.advance(HOUR);
    ring('+447700900456'); // Again on the same day.
    const stopped = createContact(s.ctx, { firstName: 'Stan', phone: '+447700900001' });
    unsubscribe(s.ctx, stopped.id, 'sms', 'replied STOP');
    ring('+447700900001');
    const never = createContact(s.ctx, { firstName: 'Nora', phone: '+447700900002' });
    saveCallChoice(s.ctx, never.id, { doNotCall: true });
    ring('+447700900002');
    await look();
    expect(await textBack(s.ctx, sms)).toBe(0);
    s.ctx.advance(9 * HOUR); // 19:00.
    ring('+447700900003');
    await look();
    expect(await textBack(s.ctx, sms)).toBe(0);
    s.ctx.advance(14 * HOUR); // The next morning the moment has passed.
    expect(await textBack(s.ctx, sms)).toBe(0);
    expect(texted).toHaveLength(1);
  });

  it('does not try a text that failed again', async () => {
    connect({
      watchMissed: true,
      text: { on: true, words: 'Sorry we missed you.', from: '09:00', until: '18:00' },
    });
    ring('+442079460999');
    await look();
    let tries = 0;
    const broken: SmsTransport = {
      send: () => {
        tries++;
        return Promise.reject(new Error('landline'));
      },
    };
    expect(await textBack(s.ctx, broken)).toBe(0);
    expect(await textBack(s.ctx, broken)).toBe(0);
    expect(tries).toBe(1);
    expect(missedCalls(s.ctx)[0]?.remark).toContain('could not be sent');
  });
});

/** Runs the little language of the opening hours, as Twilio describes it. */
function liquid(template: string, seconds: number): string {
  const vars: Record<string, number | string> = {};
  const value = (x: string): number | string =>
    x.startsWith("'") ? x.slice(1, -1) : /^-?\d+$/.test(x) ? Number(x) : (vars[x] ?? '');
  const test = (words: string): boolean =>
    words.split(' or ').some((or) =>
      or.split(' and ').every((one) => {
        const [a = '', op, b = ''] = one.trim().split(/\s+/);
        const [x, y] = [value(a), value(b)];
        return op === '==' ? x === y : op === '<' ? x < y : op === '>=' ? x >= y : false;
      }),
    );
  const stack: { on: boolean; done: boolean }[] = [];
  let out = '';
  for (const part of template.match(/\{%.*?%\}|\{\{.*?\}\}|[^{]+/g) ?? []) {
    const inner = part.slice(2, -2).trim();
    const top = stack.at(-1);
    const on = () => stack.every((x) => x.on);
    if (inner.startsWith('if ')) {
      const yes = test(inner.slice(3));
      stack.push({ on: yes, done: yes });
    } else if (inner.startsWith('elsif ') && top) {
      top.on = !top.done && test(inner.slice(6));
      top.done ||= top.on;
    } else if (inner === 'else' && top) top.on = !top.done;
    else if (inner === 'endif') stack.pop();
    else if (inner.startsWith('assign ') && on()) {
      const [, name = '', rest = ''] = /^assign (\w+) = (.*)$/.exec(inner) ?? [];
      const [first = '', ...filters] = rest.split('|').map((x) => x.trim());
      let v = value(first);
      for (const f of filters) {
        const [op, arg = ''] = f.split(':').map((x) => x.trim());
        const n = Number(value(arg));
        if (op === 'date') v = String(seconds);
        else if (op === 'plus') v = Number(v) + n;
        else if (op === 'modulo') v = Number(v) % n;
        else if (op === 'divided_by') v = Math.floor(Number(v) / n);
      }
      vars[name] = v;
    } else if (part.startsWith('{{') && on()) out += String(value(inner));
  }
  return out;
}

describe('the phone menu', () => {
  const menu = {
    ...DEFAULT_MENU,
    options: [
      {
        key: '1',
        label: 'Sales',
        ring: { phones: ['07700 900001', '07700 900002'], together: false },
      },
      {
        key: '2',
        label: 'Help {{ x }}',
        ring: { phones: ['07700 900003', '07700 900004'], together: true },
      },
    ],
    otherwise: { phones: [], together: false },
  };
  beforeEach(() => {
    connect();
    saveSettings(s.ctx, {
      businessHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:30' },
      closedDays: [{ date: '2026-12-25', name: 'Christmas' }],
    });
  });

  it.each([
    ['2026-12-04T09:00:00Z', 'open'],
    ['2026-12-04T08:59:00Z', 'closed'],
    ['2026-12-04T17:29:00Z', 'open'],
    ['2026-12-04T17:30:00Z', 'closed'],
    ['2026-12-05T12:00:00Z', 'closed'], // Saturday.
    ['2026-12-25T12:00:00Z', 'closed'], // A closed day.
    ['2027-06-07T08:00:00Z', 'open'], // Summer time: nine o'clock in London.
    ['2027-06-07T16:30:00Z', 'closed'],
    ['2027-11-01T08:00:00Z', 'closed'], // Winter time again.
    ['2027-11-01T09:00:00Z', 'open'],
  ])('at %s it is %s', (at, answer) => {
    const settings = getSettings(s.ctx);
    if (settings === null) throw new Error('settings');
    expect(liquid(openNow(settings, s.ctx.now()), Date.parse(at) / 1000)).toBe(answer);
  });

  it('knows a place whose clocks never change', () => {
    const settings = saveSettings(s.ctx, { timezone: 'Asia/Kolkata' });
    const at = (iso: string) => liquid(openNow(settings, s.ctx.now()), Date.parse(iso) / 1000);
    expect([at('2026-12-04T03:29:00Z'), at('2026-12-04T03:30:00Z')]).toEqual(['closed', 'open']);
  });

  it('makes a flow whose every step leads somewhere', () => {
    savePhoneMenu(s.ctx, menu);
    const flow = menuFlow(s.ctx, phoneMenu(s.ctx).menu);
    const names = new Set(flow.states.map((x) => x.name));
    expect(names.size).toBe(flow.states.length);
    for (const state of flow.states) {
      for (const t of state.transitions) if (t.next !== undefined) expect(names).toContain(t.next);
    }
    const of = (name: string) => flow.states.find((x) => x.name === name);
    expect(of('greeting')?.properties.say).toContain('For Sales, press 1.');
    expect(of('greeting')?.properties.say).not.toMatch(/[{}]/);
    expect(of('option_1_1')?.properties).toMatchObject({ noun: 'number', to: '+447700900001' });
    expect(of('option_1_1_answered')?.transitions[0]?.next).toBe('option_1_2');
    expect(of('option_1_2_answered')?.transitions[0]?.next).toBe('take_message');
    expect(of('option_2_1')?.properties).toMatchObject({
      noun: 'number-multi',
      to: '+447700900003,+447700900004',
    });
    expect(of('choice')?.transitions[0]?.next).toBe('take_message');
    const plain = menuFlow(s.ctx, {
      ...DEFAULT_MENU,
      useHours: false,
      otherwise: { phones: ['07700 900001'], together: false },
    });
    expect(plain.states.find((x) => x.name === 'greeting')?.transitions[0]?.next).toBe('ring_1');
  });

  it('shows what changes, needs that very preview, and puts the old setting back', async () => {
    savePhoneMenu(s.ctx, menu);
    const preview = await previewPhoneMenu(s.ctx, phone.line);
    expect(preview.now).toBe('https://old.example/voice');
    expect(preview.steps.join('\n')).toContain(
      'Press 1 for Sales: 07700 900001, 07700 900002 ring one after another.',
    );
    await expect(publishPhoneMenu(s.ctx, phone.line, 'something else')).rejects.toThrow(
      /preview again/,
    );
    expect(phone.flows).toEqual([]);
    const live = await publishPhoneMenu(s.ctx, phone.line, preview.seen);
    expect(live.live).toMatchObject({ changed: false });
    expect(phone.setups.at(-1)?.setup.voiceUrl).toContain(phone.flows[0]?.id);
    // The messages come with the missed calls, so those stay on while it is in use.
    expect(phoneSettings(s.ctx).twilio?.watchMissed).toBe(true);
    for (const twilio of [null, { watchMissed: false }]) {
      expect(() => savePhoneSettings(s.ctx, { twilio })).toThrow(/menu is in use/);
    }
    // A change in the hours makes it out of date; publishing again keeps the first old setting.
    saveSettings(s.ctx, { closedDays: [] });
    expect(phoneMenu(s.ctx).live?.changed).toBe(true);
    const again = await previewPhoneMenu(s.ctx, phone.line);
    expect(again.now).toContain('SAM made before');
    await publishPhoneMenu(s.ctx, phone.line, again.seen);
    expect(phone.flows.map((f) => f.id)).toEqual([phone.flows[0]?.id, phone.flows[0]?.id]);
    expect((await restorePhoneNumber(s.ctx, phone.line)).live).toBeNull();
    expect(phone.setups.at(-1)?.setup.voiceUrl).toBe('https://old.example/voice');
    await expect(restorePhoneNumber(s.ctx, phone.line)).rejects.toThrow(/not in use/);
  });

  it('leaves a number alone that somebody changed at Twilio since', async () => {
    savePhoneMenu(s.ctx, menu);
    await publishPhoneMenu(s.ctx, phone.line, (await previewPhoneMenu(s.ctx, phone.line)).seen);
    const n = phone.numbers[0];
    if (n === undefined) throw new Error('number');
    n.setup = { ...n.setup, voiceUrl: 'https://new.example' };
    const before = phone.setups.length;
    await restorePhoneNumber(s.ctx, phone.line);
    expect(phone.setups).toHaveLength(before);
    n.setup = { ...n.setup, trunkSid: 'TK1' };
    expect((await previewPhoneMenu(s.ctx, phone.line)).now).toContain('trunk');
    n.setup = { ...n.setup, trunkSid: '', voiceApplicationSid: 'AP1' };
    expect((await previewPhoneMenu(s.ctx, phone.line)).now).toContain('an app');
    n.setup = { ...n.setup, voiceApplicationSid: '', voiceUrl: '' };
    const seen = await previewPhoneMenu(s.ctx, phone.line);
    expect(seen.now).toBe('nowhere yet');
    phone.line.setNumber = () => Promise.reject(new Error('Twilio said no'));
    await expect(publishPhoneMenu(s.ctx, phone.line, seen.seen)).rejects.toThrow(/said no/);
    expect(phoneMenu(s.ctx).live).toBeNull();
    phone.numbers.length = 0;
    await expect(previewPhoneMenu(s.ctx, phone.line)).rejects.toThrow(/no longer/);
  });

  it('keeps the old setting when it can’t know whether Twilio changed the number', async () => {
    savePhoneMenu(s.ctx, menu);
    const { seen } = await previewPhoneMenu(s.ctx, phone.line);
    const { setNumber } = phone.line;
    phone.line.setNumber = async (id, setup) => {
      await setNumber(id, setup);
      throw new Error('no answer in time');
    };
    await expect(publishPhoneMenu(s.ctx, phone.line, seen)).rejects.toThrow(/in time/);
    phone.line.setNumber = setNumber;
    await restorePhoneNumber(s.ctx, phone.line);
    expect(phone.setups.at(-1)?.setup.voiceUrl).toBe('https://old.example/voice');
  });

  it('refuses a menu that can’t work', () => {
    const ring = (p: string) => ({ ...menu, otherwise: { phones: [p], together: false } });
    expect(() => savePhoneMenu(s.ctx, ring('0906 123 4567'))).toThrow(/premium/);
    expect(() => savePhoneMenu(s.ctx, ring(NUMBER))).toThrow(/itself/);
    expect(() =>
      savePhoneMenu(s.ctx, { ...menu, options: [menu.options[0], menu.options[0]] }),
    ).toThrow(/twice/);
    saveSettings(s.ctx, { businessHours: null });
    expect(() => savePhoneMenu(s.ctx, menu)).toThrow(/business hours first/);
  });
});

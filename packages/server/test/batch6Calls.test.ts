import { afterEach, describe, expect, it } from 'vitest';
import {
  addCallNote,
  addMissed,
  builtInActions,
  createContact,
  createUser,
  getCallNote,
  getTask,
  initWorkspace,
  listCallNotes,
  missedCalls,
  saveOwnPhone,
  savePhoneSettings,
  saveSmsAccount,
  type Listener,
  type SmsTransport,
} from '@sam/core';
import { fakeListener, fakeModel } from '../../core/test/batch3Calls.helpers.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';
import { openWith, pairWith, sealWith } from '../../core/test/batch5Outside.phone.js';
import { MAX_PHONE_SOUND, takeSoundPart, wholeSound } from '../src/phoneSounds.js';
import { createPhoneWork } from '../src/phoneWork.js';
import { appWithRelay } from './batch5Relay.kit.js';
import { owner, teammate } from './kit.js';

const SID = `CA${'1'.repeat(32)}`;
const NUMBER = '+442079460000';
const NUMBER_SID = `PN${'1'.repeat(32)}`;

/** A pretend Twilio on the wire. */
function twilio(answer: (url: string, method: string) => unknown) {
  const asked: string[] = [];
  const fn = ((url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    asked.push(`${method} ${url}`);
    const body = answer(url, method);
    return body instanceof Error
      ? Promise.reject(body)
      : Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }) as unknown as typeof fetch;
  return { fn, asked };
}
const account = {
  provider: 'twilio',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'b'.repeat(32),
  from: NUMBER,
} as const;

describe('phoning over the app API', () => {
  it('works without any account: number, result, call-back list and call list', async () => {
    const t = twilio(() => new Error('nothing may be asked'));
    const s = await owner({ fetch: t.fn });
    await s.ok('savePhone', { settings: { country: 'GB' } });
    const c = createContact(s.ctx, { firstName: 'Priya', phone: '07700 900456' });
    expect(await s.ok('callInfo', { contactId: c.id })).toMatchObject({
      dial: '+447700900456',
      blocked: null,
      twilio: false,
      messages: [],
    });
    await s.ok('addMissedCall', { call: { contactId: c.id } });
    expect(await s.ok('missedCalls')).toMatchObject({
      waiting: [{ name: 'Priya' }],
      figures: { missed: 1 },
    });
    await s.ok('saveCallResult', {
      result: { contactId: c.id, outcome: 'connected', note: 'Hello', task: { title: 'Quote' } },
    });
    expect(await s.ok('missedCalls')).toMatchObject({ waiting: [], figures: { calledBack: 1 } });
    const { id } = await s.ok<{ id: string }>('addMissedCall', {
      call: { phone: '020 7946 0999' },
    });
    await s.ok('markCalledBack', { id });
    const list = await s.ok<{ id: string }>('makeCallList', {
      list: { name: 'All', contactIds: [c.id] },
    });
    expect(await s.ok('nextOnCallList', { id: list.id })).toMatchObject({ next: null });
    await s.ok('skipOnCallList', { id: list.id, contactId: c.id });
    await s.ok('deleteCallList', { id: list.id });
    expect(await s.ok('callLists')).toEqual([]);
    expect(
      await s.ok('saveCallChoice', { contactId: c.id, choice: { doNotCall: true } }),
    ).toMatchObject({ doNotCall: true });
    expect(await s.ok('callNumbersByPerson')).toEqual([]);
    const note = addCallNote(s.ctx, undefined, { kind: 'call', transcript: 'How much?' });
    expect(await s.ok('callNumbers', { noteId: note.id })).toMatchObject({ questions: 1 });
    await s.ok('saveMissedSender', { address: 'calls@phones.example' });
    expect(await s.ok('numbersInExample', { text: 'From 07700 900456' })).toHaveLength(1);
    await s.ok('removeMissedSender', { address: 'calls@phones.example' });
    expect(await s.ok('phoneMenu')).toMatchObject({ live: null });
    expect(await s.ok('voiceMessages')).toEqual([]);
    for (const [op, args] of [
      ['startCall', { contactId: c.id }],
      ['phoneNumbers', {}],
      ['previewPhoneMenu', {}],
    ] as const) {
      expect((await s.call(op, args)).body.error?.message).toContain('Connect your Twilio account');
    }
    expect(t.asked).toEqual([]);
  });

  it('calls through Twilio with the saved account', async () => {
    const t = twilio((url) =>
      url.includes('IncomingPhoneNumbers')
        ? {
            incoming_phone_numbers: [
              {
                sid: NUMBER_SID,
                phone_number: NUMBER,
                friendly_name: 'Office',
                voice_url: 'https://old.example',
                capabilities: { voice: true },
              },
            ],
          }
        : { sid: SID },
    );
    const s = await owner({ fetch: t.fn });
    saveSmsAccount(s.ctx, account);
    expect(await s.ok('phoneNumbers')).toEqual([
      { sid: NUMBER_SID, number: NUMBER, name: 'Office' },
    ]);
    await s.ok('savePhone', {
      settings: { country: 'GB', twilio: { number: NUMBER, numberSid: NUMBER_SID } },
    });
    expect(await s.ok('saveMyPhone', { phone: '07700 900111' })).toEqual({
      myPhone: '+447700900111',
    });
    const c = createContact(s.ctx, { firstName: 'Priya', phone: '07700 900456' });
    const placed = await s.ok<{ id: string }>('startCall', { contactId: c.id });
    expect(await s.ok('callInfo', { contactId: c.id })).toMatchObject({
      twilio: true,
      ongoing: { id: placed.id, status: 'ringing_you' },
    });
    expect((await s.call('leaveVoicemail', { id: placed.id, message: 'x' })).status).not.toBe(200);
    await s.ok('hangUp', { id: placed.id });
    const m = await s.ok<{ id: string }>('addVoiceMessage', {
      message: { name: 'Typed', words: 'Please call us back today.', marketing: false },
    });
    expect(await s.ok('callInfo', { contactId: c.id })).toMatchObject({
      messages: [{ name: 'Typed', blocked: expect.stringContaining('computer’s voice') as string }],
    });
    await s.ok('deleteVoiceMessage', { id: m.id });
    const menu = await s.ok<{ menu: object }>('phoneMenu');
    await s.ok('savePhoneMenu', { menu: { ...menu.menu, useHours: false } });
    expect(await s.ok('previewPhoneMenu')).toMatchObject({ now: 'https://old.example' });
    expect((await s.call('publishPhoneMenu', { seen: 'something else' })).status).toBe(409);
    expect((await s.call('restorePhoneNumber')).status).toBe(409);
    expect(t.asked.filter((a) => a.includes('studio'))).toEqual([]);
  });

  it('lets the team call but not change how, and viewers only look', async () => {
    const s = await owner();
    const c = createContact(s.ctx, { firstName: 'Priya', phone: '07700 900456' });
    const staff = await teammate(s.ctx, s.base, 'staff');
    const result = { contactId: c.id, outcome: 'busy' };
    expect(await staff('saveCallResult', { result })).toBe(200);
    for (const op of ['savePhone', 'phoneMenu', 'publishPhoneMenu', 'saveMissedSender']) {
      expect(await staff(op), op).toBe(403);
    }
    const viewer = await teammate(s.ctx, s.base, 'viewer');
    expect(await viewer('missedCalls')).toBe(200);
    for (const op of ['saveCallResult', 'startCall', 'addMissedCall', 'saveCallChoice']) {
      expect(await viewer(op), op).toBe(403);
    }
  });
});

describe('what goes on by itself', () => {
  function setup(o: { listener?: Listener; answer?: (url: string) => unknown } = {}) {
    const ctx = makeCtx();
    const workspace = initWorkspace(tempDir('calls6'), { name: 'Bloom' });
    const user = createUser(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      role: 'owner',
      password: 'correct horse battery',
    });
    savePhoneSettings(ctx, { country: 'GB' });
    const t = twilio(o.answer ?? (() => ({ calls: [] })));
    let now = 0;
    const sms: SmsTransport = { send: () => Promise.reject(new Error('no text is sent')) };
    const work = createPhoneWork(ctx, {
      fetch: t.fn,
      listener: o.listener,
      workspace,
      model: () => fakeModel(),
      registry: builtInActions(),
      sms,
      clock: () => now,
    });
    const later = (ms: number) => {
      now += ms;
      ctx.advance(ms);
    };
    return { ctx, workspace, work, t, user, later };
  }

  it('asks nothing without an account, looks for missed calls once a minute, and backs off', async () => {
    let broken = false;
    const s = setup({ answer: () => (broken ? new Error('away') : { calls: [] }) });
    await s.work.calls();
    expect(s.t.asked).toEqual([]);
    saveSmsAccount(s.ctx, account);
    savePhoneSettings(s.ctx, {
      twilio: { number: NUMBER, numberSid: NUMBER_SID, watchMissed: true },
    });
    saveOwnPhone(s.ctx, s.user.id, '07700 900111');
    for (let i = 0; i < 10; i++) {
      await s.work.calls();
      s.later(2_000);
    }
    expect(s.t.asked).toHaveLength(1);
    broken = true;
    s.later(60_000);
    let failed = 0;
    for (let i = 0; i < 600; i++) {
      await s.work.calls().catch(() => failed++);
      s.later(2_000);
    }
    // Twenty minutes away: asked a few times, not six hundred.
    expect(failed).toBeGreaterThan(2);
    expect(failed).toBeLessThan(8);
  });

  it('writes voicemails down on this Mac and puts the words in the task', async () => {
    const s = setup({ listener: fakeListener('It is Priya, please ring me about the boxes.') });
    const m = addMissed(s.ctx, { source: 'email', number: '+447700900456', at: s.ctx.now() });
    const note = addCallNote(s.ctx, s.workspace, {
      kind: 'call',
      sound: { name: 'v.wav', data: Buffer.from('sound').toString('base64') },
    });
    s.ctx.db
      .prepare('UPDATE missed_calls SET note_id = ?, message_read = 0 WHERE id = ?')
      .run(note.id, m?.id);
    await s.work.voicemails();
    expect(getCallNote(s.ctx, note.id).transcript).toContain('about the boxes');
    expect(getTask(s.ctx, m?.taskId ?? '').details).toContain('about the boxes');
  });

  it('tries a recording that can’t be written down only once', async () => {
    let tries = 0;
    const listener: Listener = {
      ...fakeListener(''),
      write: () => {
        tries++;
        return Promise.reject(new Error('no speech'));
      },
    };
    const s = setup({ listener });
    const m = addMissed(s.ctx, { source: 'email', number: '+447700900456', at: s.ctx.now() });
    const note = addCallNote(s.ctx, s.workspace, {
      kind: 'call',
      sound: { name: 'v.wav', data: Buffer.from('sound').toString('base64') },
    });
    s.ctx.db.prepare('UPDATE missed_calls SET note_id = ? WHERE id = ?').run(note.id, m?.id);
    for (let i = 0; i < 3; i++) await s.work.voicemails().catch(() => undefined);
    expect(tries).toBe(1);
    expect(missedCalls(s.ctx)).toHaveLength(1);
  });
});

describe('a recording from a phone', () => {
  const b64 = (b: Buffer) => b.toString('base64url');

  it('is put together from its pieces, in order only', () => {
    expect(takeSoundPart('p', 0, b64(Buffer.from('abc')))).toEqual({ size: 3 });
    expect(takeSoundPart('p', 3, b64(Buffer.from('de')))).toEqual({ size: 5 });
    expect(wholeSound('p', 5).toString()).toBe('abcde');
    expect(() => wholeSound('p', 5)).toThrow(/broke off/);
    expect(() => wholeSound('p', undefined)).toThrow(/broke off/);
    expect(() => takeSoundPart('p', 3, b64(Buffer.from('de')))).toThrow(/broke off/);
    expect(() => takeSoundPart('p', 0, '')).toThrow(/broke off/);
    expect(() => takeSoundPart('p', 0, 5)).toThrow(/broke off/);
    takeSoundPart('p', 0, b64(Buffer.from('old')));
    takeSoundPart('p', 0, b64(Buffer.from('new!')));
    expect(wholeSound('p', 4).toString()).toBe('new!');
    takeSoundPart('p', 0, b64(Buffer.alloc(MAX_PHONE_SOUND)));
    expect(() => takeSoundPart('p', MAX_PHONE_SOUND, b64(Buffer.from('x')))).toThrow(/30 MB/);
  });

  const kits: Awaited<ReturnType<typeof appWithRelay>>[] = [];
  afterEach(async () => {
    await Promise.all(kits.splice(0).map((k) => k.app.stop()));
  });

  it('reaches the computer sealed, through the relay, with the result of a call', async () => {
    const k = await appWithRelay();
    kits.push(k);
    await k.call('openOutsideDoor', { door: 'phones' });
    const { code } = await k.call<{ code: string }>('startPhonePairing');
    const carry = async (to: string, box: string) => {
      const res = await k.net(`${k.base}/phone/ask`, {
        method: 'POST',
        body: JSON.stringify({ to, box }),
      });
      if (!res.ok) throw new Error(`relay ${String(res.status)}`);
      return res.text();
    };
    const { channel, key } = await pairWith(code, carry);
    let n = 0;
    const ask = async (op: string, args: object = {}) => {
      const box = await sealWith(key, `up:${channel}`, { n: ++n, op, args });
      return (await openWith(key, `down:${channel}`, await carry(channel, box))) as {
        result?: unknown;
        error?: string;
      };
    };
    await ask('choosePin', { pin: '480913' });
    const zoe = createContact(k.ctx, { firstName: 'Zoe', phone: '+447700900456' });
    // The largest piece the page sends fits through the relay.
    const sound = Buffer.alloc(70_000, 'zoe-secret ');
    expect(await ask('soundPart', { at: 0, data: b64(sound.subarray(0, 65_536)) })).toMatchObject({
      result: { size: 65_536 },
    });
    await ask('soundPart', { at: 65_536, data: b64(sound.subarray(65_536)) });
    expect(
      await ask('soundDone', {
        size: sound.length,
        name: 'Garden.m4a',
        title: 'The garden',
        contactId: zoe.id,
      }),
    ).toMatchObject({ result: { title: 'The garden' } });
    expect(listCallNotes(k.ctx, {})).toMatchObject([
      { kind: 'meeting', title: 'The garden', contactId: zoe.id, sound: { sizeBytes: 70_000 } },
    ]);
    expect((await ask('soundDone', { size: 1, name: 'x', title: 'x' })).error).toMatch(/broke off/);
    expect(await ask('callInfo', { contactId: zoe.id })).toMatchObject({
      result: { dial: '+447700900456' },
    });
    await ask('saveCallResult', { result: { contactId: zoe.id, outcome: 'no answer' } });
    expect(await ask('missedCalls')).toMatchObject({ result: { waiting: [] } });
    // A call that costs money is not placed from a phone.
    expect((await ask('startCall', { contactId: zoe.id })).error).toBe(
      'That does not work on a phone',
    );
    await ask('lock');
    expect((await ask('soundPart', { at: 0, data: 'YQ' })).result).toEqual({ locked: true });
    expect(k.seen.map((x) => x.url + x.body).join('\n')).not.toMatch(/garden|zoe-secret/i);
  });
});

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  aiVisitReport,
  answerAiVisitors,
  assistantAsksOf,
  blockSender,
  bookSlot,
  closeAiDoor,
  createBookingPage,
  createContact,
  createPortalLink,
  decideAssistantAsk,
  doorAddresses,
  doorAllows,
  eraseContact,
  exportContactData,
  getAiDoor,
  listAssistantAsks,
  listTasks,
  mergeContacts,
  publishAiDoor,
  receiveAiAsk,
  saveAiDoor,
  saveRelayConnection,
  saveSettings,
  sendCallerCode,
  setAiStopped,
  suppress,
  tidyAiVisitors,
  type AiDoor,
  type OutgoingEmail,
} from '../src/index.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
const DOOR: AiDoor = {
  on: true,
  facts: true,
  booking: true,
  quote: true,
  lookup: true,
  support: true,
  perDay: 10,
  about: '',
  phone: '',
  email: '',
  website: '',
  address: false,
  hours: true,
  prices: false,
  productIds: [],
};

function start(door: Partial<AiDoor> = {}): TestCtx {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  saveAiDoor(ctx, { ...DOOR, ...door });
  return ctx;
}
const ref = () => randomBytes(32).toString('base64url');
let n = 0;
const receive = (ctx: TestCtx, ask: Record<string, unknown>, key = `k${String(n++)}`) => {
  receiveAiAsk(ctx, { ref: ref(), assistant: 'Helper', ...ask }, { key, at: ctx.now() });
};
const QUOTE = { type: 'quote', name: 'Bo Park', email: 'bo@x.example', phone: '', what: 'Tables' };
const code = (email: string, r = ref()) => ({ type: 'code', email, ref: r });

const connect = (ctx: TestCtx) =>
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'a'.repeat(20),
    pullKey: 'k'.repeat(30),
  });
const answering = (status: number, body: unknown = {}) => {
  const asked: { method: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = ((_: string, init: RequestInit) => {
    asked.push({ method: init.method ?? '', body: JSON.parse(init.body as string) as never });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { asked, fetchImpl };
};
const mailbox = () => {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (m: OutgoingEmail) => {
      sent.push(m);
      return Promise.resolve({ providerMessageId: `m${String(sent.length)}` });
    },
  };
};

describe('the owner’s rules', () => {
  it('starts with everything off, and opens only what was picked', () => {
    const ctx = makeCtx();
    expect(getAiDoor(ctx)).toMatchObject({ on: false, booking: false, lookup: false });
    expect(doorAllows(ctx, 'facts')).toBe(false);
    expect(doorAddresses(ctx)).toBeNull();
    const none = { facts: false, booking: false, quote: false, lookup: false, support: false };
    expect(() => saveAiDoor(ctx, { ...DOOR, ...none })).toThrow('Pick at least one');
    saveAiDoor(ctx, { ...DOOR, ...none, on: false });
    saveAiDoor(ctx, { ...DOOR, ...none, quote: true });
    expect(doorAllows(ctx, 'quote')).toBe(true);
    expect(doorAllows(ctx, 'booking')).toBe(false);
  });

  it('refuses what is not allowed, also when all AI is stopped or the door just closed', () => {
    const ctx = start({ booking: false });
    const booking = {
      type: 'booking',
      name: 'A',
      email: 'a@x.example',
      page: 'p',
      start: ctx.now().toISOString(),
      note: '',
    };
    expect(() => {
      receive(ctx, booking);
    }).toThrow('may not ask');
    setAiStopped(ctx, true);
    expect(() => {
      receive(ctx, QUOTE);
    }).toThrow('may not ask');
    setAiStopped(ctx, false);
    receive(ctx, QUOTE);
    expect(closeAiDoor(ctx)).toMatchObject({ on: false, quote: true });
    expect(() => {
      receive(ctx, QUOTE);
    }).toThrow('may not ask');
  });

  it('keeps to the number a day, takes each request once and respects blocked senders', () => {
    const ctx = start({ perDay: 2 });
    receive(ctx, QUOTE, 'same');
    receive(ctx, QUOTE, 'same');
    expect(listAssistantAsks(ctx)).toHaveLength(1);
    blockSender(ctx, 'spam.example');
    expect(() => {
      receive(ctx, { ...QUOTE, email: 'x@spam.example' });
    }).toThrow('blocked');
    receive(ctx, QUOTE);
    expect(() => {
      receive(ctx, QUOTE);
    }).toThrow('more than you allow');
    ctx.advance(DAY);
    receive(ctx, QUOTE);
    // One reminder, however many wait.
    expect(listTasks(ctx).items.filter((t) => t.title.includes('AI assistants'))).toHaveLength(1);
    expect(() => {
      receive(ctx, { ...QUOTE, extra: 1 });
    }).toThrow('Invalid');
  });
});

describe('a person decides', () => {
  it('says no with a word of explanation, once', async () => {
    const ctx = start();
    connect(ctx);
    receive(ctx, { ...QUOTE, phone: 'call me' });
    const [asked] = listAssistantAsks(ctx);
    expect(asked?.facts).toContainEqual({ label: 'Phone', value: 'call me' });
    const id = asked?.id ?? '';
    expect(decideAssistantAsk(ctx, id, { approve: false, message: 'Fully booked' })).toBeNull();
    expect(() => decideAssistantAsk(ctx, id, { approve: true })).toThrow('not found');
    // What was asked is gone, and the answer goes once.
    const row = ctx.db.prepare('SELECT * FROM assistant_asks').get() as Record<string, unknown>;
    expect([row.details, row.email]).toEqual([null, null]);
    expect(row.answer).toContain('It says: Fully booked');
    await expect(answerAiVisitors(ctx, null, answering(500).fetchImpl)).rejects.toThrow('500');
    const relay = answering(200);
    expect(await answerAiVisitors(ctx, null, relay.fetchImpl)).toEqual({ answered: 1 });
    expect(await answerAiVisitors(ctx, null, relay.fetchImpl)).toEqual({ answered: 0 });
    expect(JSON.stringify(relay.asked)).not.toContain('Fully booked');
  });

  it('never books a time that was taken meanwhile', () => {
    const ctx = start();
    const page = createBookingPage(ctx, {
      title: 'Call',
      durationMinutes: 30,
      availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
    });
    const at = '2026-12-05T10:00:00.000Z';
    receive(ctx, {
      type: 'booking',
      page: page.slug,
      start: at,
      name: 'Bo',
      email: 'bo@x.example',
      note: 'Hi',
    });
    bookSlot(ctx, { page: page.id, start: at, name: 'Ann', email: 'ann@x.example' });
    const id = listAssistantAsks(ctx)[0]?.id ?? '';
    expect(() => decideAssistantAsk(ctx, id, { approve: true })).toThrow('no longer free');
    // Still waiting, so the person can say no and why.
    expect(listAssistantAsks(ctx)).toHaveLength(1);
  });

  it('makes the deal for a quote on the customer who is already there', () => {
    const ctx = start();
    const bo = createContact(ctx, { firstName: 'Bo', email: 'bo@x.example' });
    receive(ctx, { ...QUOTE, phone: 'none' });
    expect(listAssistantAsks(ctx)[0]).toMatchObject({ contactId: bo.id, contactName: 'Bo' });
    const done = decideAssistantAsk(ctx, listAssistantAsks(ctx)[0]?.id ?? '', { approve: true });
    expect(done?.type).toBe('deal');
    expect(ctx.db.prepare('SELECT body FROM notes').pluck().get()).toContain('Phone: none.');
    expect(aiVisitReport(ctx).requests[0]).toMatchObject({ status: 'approved', result: done });
  });

  it('takes support requests only from the holder of a working link, for their own tickets', () => {
    const ctx = start();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    saveRelayConnection(ctx, connect(ctx));
    const token = createPortalLink(ctx, ann.id).url?.split('/').at(-1) ?? '';
    const ask = { type: 'support', token, subject: 'Hi', ticket: null, text: 'Help' };
    expect(() => {
      receive(ctx, { ...ask, token: ref() });
    }).toThrow('expired');
    expect(() => {
      receive(ctx, { ...ask, subject: '' });
    }).toThrow('needs a subject');
    expect(() => {
      receive(ctx, { ...ask, ticket: 7 });
    }).toThrow('No ticket #7');
    receive(ctx, ask);
    expect(listAssistantAsks(ctx)[0]?.contactName).toBe('ann@x.example');
    expect(
      decideAssistantAsk(ctx, listAssistantAsks(ctx)[0]?.id ?? '', { approve: true })?.type,
    ).toBe('ticket');
    const number = ctx.db.prepare('SELECT number FROM tickets').pluck().get() as number;
    receive(ctx, { ...ask, ticket: number, text: 'More' });
    const answer = listAssistantAsks(ctx)[0];
    expect(answer?.facts[0]).toEqual({ label: 'Answers request', value: `#${String(number)}` });
    // The ticket went to somebody else before anyone said yes.
    const bo = createContact(ctx, { email: 'bo@x.example' });
    ctx.db.prepare('UPDATE tickets SET contact_id = ?').run(bo.id);
    expect(() => decideAssistantAsk(ctx, answer?.id ?? '', { approve: true })).toThrow('not found');
  });
});

describe('one-time codes', () => {
  it('sends a few a day at most, never over a colleague’s check, and only by email', async () => {
    const ctx = start();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const mail = mailbox();
    receive(ctx, code('ann@x.example'));
    await answerAiVisitors(ctx, null);
    expect(mail.sent).toHaveLength(0); // no mailbox yet, and it is not tried again
    for (let i = 0; i < 5; i++) {
      receive(ctx, code('ann@x.example'));
      await answerAiVisitors(ctx, mail);
      ctx.advance(11 * 60_000);
    }
    expect(mail.sent).toHaveLength(3);
    ctx.advance(DAY);
    const check = await sendCallerCode(
      ctx,
      { contactId: ann.id, by: 'Sam', method: 'email' },
      { email: mail },
    );
    receive(ctx, code('ann@x.example'));
    await answerAiVisitors(ctx, mail);
    expect(mail.sent).toHaveLength(4);
    expect(
      ctx.db.prepare('SELECT status FROM caller_checks WHERE id = ?').pluck().get(check.id),
    ).toBe('waiting');
    ctx.advance(DAY);
    receive(ctx, code('ann@x.example'));
    closeAiDoor(ctx);
    await answerAiVisitors(ctx, mail);
    expect(mail.sent).toHaveLength(4);
  });

  it('gives nothing away when the address can’t be written to, or the code is guessed at', async () => {
    const ctx = start();
    const mail = mailbox();
    createContact(ctx, { email: 'gone@x.example' });
    suppress(ctx, 'email', 'gone@x.example', 'hard_bounce');
    const r = ref();
    receive(ctx, code('gone@x.example', r));
    await answerAiVisitors(ctx, mail);
    expect(mail.sent).toHaveLength(0);
    const tryCode = (reference: string, said: string) => {
      receiveAiAsk(
        ctx,
        { type: 'lookup', ref: reference, code: said, number: '' },
        { key: 'x', at: ctx.now() },
      );
      return ctx.db
        .prepare('SELECT status, answer FROM assistant_asks WHERE reference = ?')
        .get(reference);
    };
    const refused = tryCode(r, '123456');
    expect(refused).toMatchObject({
      status: 'waiting',
      answer: expect.stringContaining('did not work') as string,
    });
    createContact(ctx, { email: 'ann@x.example' });
    const s = ref();
    receive(ctx, code('ann@x.example', s));
    await answerAiVisitors(ctx, mail);
    const right = /is (\d{6})/.exec(mail.sent[0]?.text ?? '')?.[1] ?? '';
    const wrong = right === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) expect(tryCode(s, wrong)).toEqual(refused);
    // After three wrong ones the right one is too late.
    expect(tryCode(s, right)).toEqual(refused);
    expect(() => tryCode(ref(), right)).toThrow('over');
  });

  it('says so when a customer has nothing under that number', async () => {
    const ctx = start();
    createContact(ctx, { email: 'ann@x.example' });
    const mail = mailbox();
    const r = ref();
    receive(ctx, code('ann@x.example', r));
    await answerAiVisitors(ctx, mail);
    const right = /is (\d{6})/.exec(mail.sent[0]?.text ?? '')?.[1] ?? '';
    receiveAiAsk(
      ctx,
      { type: 'lookup', ref: r, code: right, number: 'INV-9' },
      { key: 'x', at: ctx.now() },
    );
    expect(ctx.db.prepare('SELECT status, answer FROM assistant_asks').get()).toMatchObject({
      status: 'answered',
      answer: expect.stringContaining('no invoice or order') as string,
    });
  });
});

describe('telling the relay', () => {
  it('sends changes once, copes with an older relay, and keeps the counts', async () => {
    const never = makeCtx();
    expect(await publishAiDoor(never, answering(500).fetchImpl)).toEqual({ sent: false });
    const ctx = start();
    connect(ctx);
    await expect(publishAiDoor(ctx, answering(404).fetchImpl)).rejects.toThrow('older version');
    await expect(publishAiDoor(ctx, answering(500).fetchImpl)).rejects.toThrow('500');
    const visit = { day: '2026-12-03', assistant: 'Helper', action: 'read_facts', n: 3 };
    const relay = answering(200, { visits: [visit] });
    expect(await publishAiDoor(ctx, relay.fetchImpl)).toEqual({ sent: true });
    expect(await publishAiDoor(ctx, relay.fetchImpl)).toEqual({ sent: false });
    ctx.advance(11 * 60_000);
    expect(await publishAiDoor(ctx, relay.fetchImpl)).toEqual({ sent: true });
    expect(aiVisitReport(ctx).visits).toEqual([
      { assistant: 'Helper', action: 'read_facts', visits: 3, lastDay: '2026-12-03' },
    ]);
    setAiStopped(ctx, true);
    await publishAiDoor(ctx, relay.fetchImpl);
    expect(relay.asked.at(-1)?.body).toMatchObject({ on: false, facts: null });
    setAiStopped(ctx, false);
    // Counts that make no sense are left alone.
    expect(await publishAiDoor(ctx, answering(200, { visits: 'x' }).fetchImpl)).toEqual({
      sent: true,
    });
    closeAiDoor(ctx);
    expect(await publishAiDoor(ctx, answering(404).fetchImpl)).toEqual({ sent: false });
    expect(doorAddresses(ctx)?.connect).toMatch(/\/mcp$/);
  });
});

describe('privacy', () => {
  it('forgets old requests and visits', () => {
    const ctx = start();
    receive(ctx, QUOTE);
    receive(ctx, code('ann@x.example'));
    ctx.db
      .prepare("INSERT INTO assistant_visits VALUES ('2026-12-03', 'Helper', 'read_facts', 1)")
      .run();
    ctx.advance(2 * DAY);
    tidyAiVisitors(ctx);
    const states = () =>
      aiVisitReport(ctx, 90)
        .requests.map((r) => `${r.kind} ${r.status}`)
        .sort();
    expect(states()).toEqual(['lookup expired', 'quote waiting']);
    ctx.advance(30 * DAY);
    tidyAiVisitors(ctx);
    expect(states()).toEqual(['lookup expired', 'quote expired']);
    ctx.advance(60 * DAY);
    tidyAiVisitors(ctx);
    expect(ctx.db.prepare('SELECT count(*) FROM assistant_asks').pluck().get()).toBe(0);
    expect(ctx.db.prepare('SELECT count(*) FROM assistant_visits').pluck().get()).toBe(0);
  });

  it('exports and erases what was asked in someone’s name, without the secrets', () => {
    const ctx = start();
    receive(ctx, { ...QUOTE, email: 'Bo@x.example' });
    const bo = createContact(ctx, { email: 'bo@x.example' });
    const other = createContact(ctx, { email: 'bo2@x.example' });
    receive(ctx, { ...QUOTE, email: 'bo2@x.example' });
    mergeContacts(ctx, bo.id, other.id);
    const data = exportContactData(ctx, bo.id).askedByAiAssistants as Record<string, unknown>[];
    expect(data).toHaveLength(2);
    expect(data[0]).not.toHaveProperty('reference');
    eraseContact(ctx, bo.id, 'bo@x.example');
    expect(assistantAsksOf(ctx, bo.id, ['bo@x.example'])).toEqual([]);
    expect(ctx.db.prepare('SELECT count(*) FROM assistant_asks').pluck().get()).toBe(0);
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  answerReach,
  builtInActions,
  confirmPhone,
  createContact,
  createSlackChat,
  createUser,
  setUserDisabled,
  getUser,
  listAiQuestions,
  listContacts,
  listPendingChanges,
  reachPeople,
  reachWaiting,
  receiveTwilioSms,
  removeReachPerson,
  removeSlackChat,
  saveReachSettings,
  saveSlackChat,
  saveSmsAccount,
  setUserAccess,
  slackChatStatus,
  startPhone,
  startSlackPerson,
  suppressionReason,
  takeQuestion,
  takeTeamText,
  twilioSignature,
  type ChatModel,
  type ChatReply,
  type OutgoingSms,
  type User,
} from '../src/index.js';
import { shortAnswer } from '../src/ai/shortAnswer.js';
import type { LiveHandlers } from '../src/security/liveSocket.js';
import { makeCtx, type TestCtx } from './helpers.js';

const TOKEN = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const PHONE = '+447700900123';
const HOOK = 'https://relay.example/sms';
const registry = builtInActions();

function answers(
  ...replies: (string | Partial<ChatReply> | Error)[]
): ChatModel & { asked: string[] } {
  const asked: string[] = [];
  return {
    name: 'fake',
    asked,
    chat: (messages) => {
      asked.push(messages.map((m) => m.content).join('\n'));
      const next = replies.length > 1 ? replies.shift() : replies[0];
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(
        typeof next === 'string'
          ? { content: next, toolCalls: [] }
          : { content: '', toolCalls: [], ...next },
      );
    },
  };
}
const newTask: Partial<ChatReply> = {
  toolCalls: [{ id: '1', name: 'create_task', arguments: { title: 'Call the florist' } }],
};
const phone = () => {
  const sent: OutgoingSms[] = [];
  return {
    sent,
    send: (m: OutgoingSms) => {
      sent.push(m);
      return Promise.resolve({ providerMessageId: `SM${String(sent.length)}` });
    },
  };
};

function setup() {
  const ctx = makeCtx();
  const make = (name: string, role: 'owner' | 'staff'): User =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@biz.example`,
      name,
      password: 'a long password 1',
      role,
    });
  const olive = make('Olive', 'owner');
  const kim = make('Kim', 'staff');
  saveSmsAccount(ctx, {
    provider: 'twilio',
    accountSid: `AC${'1'.repeat(32)}`,
    authToken: TOKEN,
    from: '+447700900000',
  });
  saveReachSettings(ctx, olive, { texts: true, slack: true });
  return { ctx, olive, kim };
}

const codeIn = (text: string | undefined) => /\d{8}/.exec(text ?? '')?.[0] ?? '';
async function connectPhone(ctx: TestCtx, user: User, number = PHONE) {
  const sms = phone();
  await startPhone(ctx, user, number, sms);
  confirmPhone(ctx, user, codeIn(sms.sent[0]?.text));
}
let sid = 0;
function text(ctx: TestCtx, body: string, over: Record<string, string> = {}, at?: Date) {
  sid += 1;
  const params = { From: PHONE, Body: body, MessageSid: `SM${String(sid)}`, ...over };
  return receiveTwilioSms(ctx, {
    url: HOOK,
    body: new URLSearchParams(params).toString(),
    signature: twilioSignature(TOKEN, HOOK, params),
    ...(at === undefined ? {} : { at }),
  });
}

describe('confirming a phone', () => {
  it('needs the code that was sent to it, in time, with few tries', async () => {
    const { ctx, olive, kim } = setup();
    const sms = phone();
    await expect(startPhone(ctx, olive, 'my phone', sms)).rejects.toThrow(/with its country/);
    await startPhone(ctx, olive, '+44 7700 900123', sms);
    expect(sms.sent[0]).toMatchObject({ to: PHONE, via: 'sms' });
    const code = codeIn(sms.sent[0]?.text);
    expect(() => confirmPhone(ctx, kim, code)).toThrow(/no longer works/);
    expect(() => confirmPhone(ctx, olive, '1')).toThrow(/not the code/);
    expect(confirmPhone(ctx, olive, `${code.slice(0, 4)} ${code.slice(4)}`)).toMatchObject([
      { name: 'Olive', via: 'text', address: PHONE, asked: 0 },
    ]);
    // The same code again, and the same number for someone else.
    expect(() => confirmPhone(ctx, olive, code)).toThrow(/no longer works/);
    await expect(connectPhone(ctx, kim)).rejects.toThrow(/Someone else/);

    await startPhone(ctx, kim, '+447700900124', sms);
    for (let i = 0; i < 5; i++) expect(() => confirmPhone(ctx, kim, '0')).toThrow(/not the code/);
    expect(() => confirmPhone(ctx, kim, codeIn(sms.sent.at(-1)?.text))).toThrow(/no longer/);
    await startPhone(ctx, kim, '+447700900124', sms);
    ctx.advance(11 * 60_000);
    expect(() => confirmPhone(ctx, kim, codeIn(sms.sent.at(-1)?.text))).toThrow(/no longer/);
    await expect(startPhone(ctx, kim, '+447700900124', sms)).rejects.toThrow(/Too many codes/);
  });

  it('is refused while it is off, after STOP, and when the text can not go', async () => {
    const { ctx, olive } = setup();
    const broken = { send: () => Promise.reject(new Error('no credit')) };
    await expect(startPhone(ctx, olive, PHONE, broken)).rejects.toThrow(/no credit/);
    text(ctx, 'STOP');
    await expect(startPhone(ctx, olive, PHONE, phone())).rejects.toThrow(/no more texts/);
    saveReachSettings(ctx, olive, { texts: false, slack: false });
    await expect(startPhone(ctx, olive, PHONE, phone())).rejects.toThrow(/is off/);
    expect(() => startSlackPerson(ctx, olive)).toThrow(/is off/);
  });
});

describe('asking by text', () => {
  it('answers the confirmed phone shortly, without details, and keeps no copy', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    text(ctx, 'Who should I call?');
    expect(reachWaiting(ctx)).toBe(true);
    // No customer was made of it.
    expect(listContacts(ctx).items).toEqual([]);
    const sms = phone();
    const model = answers('**Ann Lee**: ann@x.example, +44 7700 900555.');
    expect(await answerReach(ctx, { model, registry, sms, slack: null })).toBe(1);
    expect(sms.sent).toMatchObject([{ to: PHONE, via: 'sms', text: 'Ann Lee : […], […].' }]);
    expect(reachWaiting(ctx)).toBe(false);
    expect(ctx.db.prepare('SELECT body, status FROM reach_messages').all()).toEqual([
      { body: '', status: 'answered' },
    ]);
    expect(listAiQuestions(ctx).items).toMatchObject([
      { userName: 'Olive', question: 'Who should I call?' },
    ]);
    expect(await answerReach(ctx, { model, registry, sms, slack: null })).toBe(0);
  });

  it('only prepares changes: each waits for approval inside SAM', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    text(ctx, 'Remind me to call the florist', { From: `whatsapp:${PHONE}` });
    const sms = phone();
    const model = answers(newTask, 'I will add the task.');
    await answerReach(ctx, { model, registry, sms, slack: null });
    expect(sms.sent[0]).toMatchObject({ via: 'whatsapp' });
    expect(sms.sent[0]?.text).toMatch(/Nothing has changed yet: approve it in SAM\.$/);
    expect(ctx.db.prepare('SELECT count(*) FROM tasks').pluck().get()).toBe(0);
    expect(listPendingChanges(ctx).items).toMatchObject([
      {
        tool: 'create_task',
        status: 'waiting',
        userId: olive.id,
        requestedBy: 'a text from your phone',
      },
    ]);
  });

  it('leaves everyone else’s texts, and texts Twilio did not sign, alone', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    text(ctx, 'hello', { From: '+447700900999' });
    expect(ctx.db.prepare('SELECT count(*) FROM text_held').pluck().get()).toBe(1);
    expect(takeTeamText(ctx, { from: '???', text: 'x', via: 'sms', key: 'k' })).toBe(false);
    expect(() =>
      receiveTwilioSms(ctx, {
        url: HOOK,
        body: `From=${PHONE}&Body=x&MessageSid=1`,
        signature: 'x',
      }),
    ).toThrow(/did not come from Twilio/);
    expect(reachWaiting(ctx)).toBe(false);
    saveReachSettings(ctx, olive, { texts: false });
    text(ctx, 'Who owes me?');
    expect(reachWaiting(ctx)).toBe(false);
  });

  it('ends with STOP, for good', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    text(ctx, 'What is due today?');
    text(ctx, 'Stop');
    expect(reachPeople(ctx)).toEqual([]);
    expect(suppressionReason(ctx, 'sms', PHONE)).not.toBeNull();
    expect(reachWaiting(ctx)).toBe(false);
  });

  it('answers nobody who was removed, switched off or stopped while the AI was thinking', async () => {
    const { ctx, olive, kim } = setup();
    await connectPhone(ctx, kim);
    const sms = phone();
    const model = answers('Fine.');
    const run = () => answerReach(ctx, { model, registry, sms, slack: null });
    text(ctx, 'one');
    saveReachSettings(ctx, olive, { texts: false });
    await run();
    saveReachSettings(ctx, olive, { texts: true });
    text(ctx, 'two');
    const during: ChatModel = {
      name: 'x',
      chat: () => {
        removeReachPerson(ctx, reachPeople(ctx)[0]?.id ?? '');
        return Promise.resolve({ content: 'Late.', toolCalls: [] });
      },
    };
    await answerReach(ctx, { model: during, registry, sms, slack: null });
    await connectPhone(ctx, kim);
    text(ctx, 'three');
    setUserDisabled(ctx, kim.id, true);
    await run();
    expect(sms.sent).toEqual([]);
    expect(model.asked).toEqual([]);
    expect(() => {
      removeReachPerson(ctx, 'nobody');
    }).toThrow(/not found/);
  });

  it('has limits, and takes each text once and only while it is fresh', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    const q = { via: 'text' as const, address: PHONE, channel: 'sms', text: 'x' };
    expect(takeQuestion(ctx, { ...q, key: 'a' })).toBe('taken');
    expect(takeQuestion(ctx, { ...q, key: 'a' })).toBe('taken');
    expect(ctx.db.prepare('SELECT count(*) FROM reach_messages').pluck().get()).toBe(1);
    text(ctx, 'old', {}, new Date(ctx.now().getTime() - 7 * 3_600_000));
    expect(
      ctx.db.prepare("SELECT count(*) FROM reach_messages WHERE status = 'waiting'").pluck().get(),
    ).toBe(1);
    for (let i = 0; i < 19; i++) takeQuestion(ctx, { ...q, key: `b${String(i)}` });
    expect(takeQuestion(ctx, { ...q, key: 'z' })).toBe('too_many');
    expect(takeQuestion(ctx, { ...q, address: '+1', key: 'y' })).toBe('unknown');
  });

  it('says so when there is no AI or it fails, and when a text can not be sent', async () => {
    const { ctx, olive } = setup();
    await connectPhone(ctx, olive);
    const sms = phone();
    text(ctx, 'one');
    await answerReach(ctx, { model: null, registry, sms, slack: null });
    expect(sms.sent[0]?.text).toMatch(/off just now/);
    text(ctx, 'two');
    await answerReach(ctx, {
      model: answers(new Error('secret trouble')),
      registry,
      sms,
      slack: null,
    });
    expect(sms.sent[1]?.text).toBe('SAM could not answer this one. Try again, or ask in SAM.');
    text(ctx, 'three');
    const broken = { send: () => Promise.reject(new Error('no credit')) };
    await expect(
      answerReach(ctx, { model: answers('Hi'), registry, sms: broken, slack: null }),
    ).rejects.toThrow('no credit');
    expect(
      ctx.db.prepare("SELECT count(*) FROM reach_messages WHERE status = 'failed'").pluck().get(),
    ).toBe(1);
  });

  it('shows someone only their own records, also from outside', async () => {
    const { ctx, olive, kim } = setup();
    createContact(ctx, {
      firstName: 'Secret',
      lastName: 'Person',
      email: 's@x.example',
      ownerId: olive.id,
    });
    createContact(ctx, {
      firstName: 'Mine',
      lastName: 'Person',
      email: 'm@x.example',
      ownerId: kim.id,
    });
    setUserAccess({ ...ctx, actor: { kind: 'user', id: olive.id, name: 'Olive' } }, kim.id, {
      sees: 'own',
      team: null,
    });
    await connectPhone(ctx, getUser(ctx, kim.id));
    text(ctx, 'Who is Person?');
    const sms = phone();
    const model = answers(
      { toolCalls: [{ id: '1', name: 'find_contacts', arguments: { search: 'Person' } }] },
      {
        toolCalls: [
          { id: '2', name: 'add_note', arguments: { contact: 's@x.example', text: 'x' } },
        ],
      },
      'Done.',
    );
    await answerReach(ctx, { model, registry, sms, slack: null });
    const read = model.asked.join('\n');
    expect(read).toContain('Mine');
    expect(read).not.toContain('Secret');
    expect(listPendingChanges(ctx).items).toEqual([]);
  });
});

it('makes an answer short and plain', () => {
  expect(shortAnswer('# Hi\n[Ann](https://a.example) at https://a.example/x', 100)).toBe(
    'Hi Ann at […]',
  );
  const long = shortAnswer('A sentence here. '.repeat(20), 100);
  expect(long.length).toBeLessThanOrEqual(100);
  expect(long).toMatch(/here\. More in SAM\.$/);
  expect(shortAnswer('word '.repeat(60), 60)).toMatch(/word… More in SAM\.$/);
});

// ---- Slack ----
const APP = { appToken: `xapp-${'1'.repeat(20)}`, botToken: `xoxb-${'2'.repeat(20)}` };

function slack(ctx: TestCtx, over: Record<string, () => Response> = {}) {
  const calls: { method: string; auth: string; body: Record<string, unknown> }[] = [];
  const sockets: { url: string; on: LiveHandlers; sent: string[]; closed: boolean }[] = [];
  const deps = {
    fetch: ((url: string, init: RequestInit) => {
      const method = url.replace('https://slack.com/api/', '');
      calls.push({
        method,
        auth: (init.headers as Record<string, string>).Authorization ?? '',
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      });
      const made = over[method];
      if (made !== undefined) return Promise.resolve(made());
      return Promise.resolve(
        Response.json({
          ok: true,
          team: 'Biz',
          ...(method === 'apps.connections.open'
            ? { url: 'wss://wss-primary.slack.com/link/?t=1' }
            : {}),
        }),
      );
    }) as unknown as typeof fetch,
    open: (url: URL, on: LiveHandlers) => {
      const s = { url: url.href, on, sent: [] as string[], closed: false };
      sockets.push(s);
      return Promise.resolve({
        send: (t: string) => {
          s.sent.push(t);
        },
        close: () => {
          s.closed = true;
        },
      });
    },
  };
  const chat = createSlackChat(ctx, deps);
  let n = 0;
  const event = (e: Record<string, unknown>, socket = sockets.at(-1)) => {
    n += 1;
    socket?.on.onText(
      JSON.stringify({
        envelope_id: `e${String(n)}`,
        type: 'events_api',
        payload: { team_id: 'T1', event_id: `Ev${String(n)}`, event: e },
      }),
    );
  };
  const dm = (words: string, user = 'U1') => {
    event({ type: 'message', channel_type: 'im', user, text: words, channel: 'D1' });
  };
  const said = () => calls.filter((c) => c.method.startsWith('chat.'));
  return { calls, sockets, deps, chat, event, dm, said };
}

describe('asking in Slack', () => {
  it('keeps the app only when Slack accepts both tokens', async () => {
    const { ctx } = setup();
    await expect(saveSlackChat(ctx, { ...APP, appToken: 'xoxb-1' })).rejects.toThrow(
      /starts with xapp-/,
    );
    for (const [answer, why] of [
      [() => Response.json({ ok: false, error: 'invalid_auth' }), /does not know this token/],
      [() => Response.json({ ok: false, error: 'odd' }), /refused this \(odd\)/],
      [() => Response.json({ hm: 1 }), /no reason/],
      [() => new Response('', { status: 429 }), /asked SAM to wait/],
      [() => new Response('not json'), /could not be reached/],
    ] as const) {
      const s = slack(ctx, { 'auth.test': answer });
      await expect(saveSlackChat(ctx, APP, s.deps)).rejects.toThrow(why);
    }
    expect(slackChatStatus(ctx).team).toBeNull();
    const s = slack(ctx);
    expect(await saveSlackChat(ctx, APP, s.deps)).toMatchObject({ team: 'Biz', connected: false });
    expect(s.calls.map((c) => c.auth)).toEqual([
      `Bearer ${APP.botToken}`,
      `Bearer ${APP.appToken}`,
    ]);
    const saved = ctx.db
      .prepare("SELECT value FROM workspace_meta WHERE key = 'app:slack-chat'")
      .get();
    expect(saved).toBeDefined();
  });

  it('answers a connected person where only they see it', async () => {
    const { ctx, olive } = setup();
    const s = slack(ctx);
    await saveSlackChat(ctx, APP, s.deps);
    await s.chat.sync();
    await s.chat.sync();
    expect(s.sockets).toHaveLength(1);
    expect(slackChatStatus(ctx)).toMatchObject({ connected: true, problem: null });
    s.sockets[0]?.on.onText('{"type":"hello"}');
    s.sockets[0]?.on.onText('not json');

    s.dm('who owes me?');
    s.dm('who owes me now?');
    await vi.waitFor(() => {
      expect(s.said()).toHaveLength(1);
    });
    expect(String(s.said()[0]?.body.text)).toMatch(/don’t know you yet/);
    expect(s.sockets[0]?.sent).toEqual(['{"envelope_id":"e1"}', '{"envelope_id":"e2"}']);

    const { code } = startSlackPerson(ctx, olive);
    s.dm(code);
    await vi.waitFor(() => {
      expect(s.said()).toHaveLength(2);
    });
    expect(reachPeople(ctx)).toMatchObject([{ via: 'slack', address: 'T1:U1', name: 'Olive' }]);

    s.event({
      type: 'app_mention',
      user: 'U1',
      text: '<@UBOT> who owes me &amp; how much?',
      channel: 'C9',
    });
    // A bot, a change to a message, and talk in a channel that is not to SAM.
    s.event({
      type: 'message',
      channel_type: 'im',
      user: 'U1',
      text: 'x',
      channel: 'D1',
      bot_id: 'B1',
    });
    s.event({
      type: 'message',
      channel_type: 'im',
      user: 'U1',
      text: 'x',
      channel: 'D1',
      subtype: 'message_changed',
    });
    s.event({ type: 'message', channel_type: 'channel', user: 'U1', text: 'x', channel: 'C9' });
    s.event({ type: 'reaction_added' });
    const model = answers('Bo & Co <b>.');
    const send = s.chat.send();
    expect(await answerReach(ctx, { model, registry, sms: phone(), slack: send })).toBe(1);
    expect(s.said().at(-1)).toMatchObject({
      method: 'chat.postEphemeral',
      auth: `Bearer ${APP.botToken}`,
      body: { channel: 'C9', user: 'U1', text: 'Bo &amp; Co &lt;b .', mrkdwn: false },
    });
    expect(listAiQuestions(ctx).items[0]?.question).toBe('who owes me & how much?');
  });

  it('lets nobody guess codes', async () => {
    const { ctx, olive } = setup();
    const s = slack(ctx);
    await saveSlackChat(ctx, APP, s.deps);
    await s.chat.sync();
    const { code } = startSlackPerson(ctx, olive);
    for (let i = 0; i < 10; i++) s.dm(`1000000${String(i)}`, 'U7');
    s.dm(code, 'U7');
    await new Promise((r) => setTimeout(r, 0));
    expect(reachPeople(ctx)).toEqual([]);
  });

  it('comes back after a break, with longer pauses, and stops when switched off', async () => {
    const { ctx, olive } = setup();
    const s = slack(ctx);
    await saveSlackChat(ctx, APP, s.deps);
    await s.chat.sync();
    s.sockets[0]?.on.onClose('It hung up');
    expect(slackChatStatus(ctx)).toMatchObject({ connected: false, problem: 'It hung up' });
    await s.chat.sync();
    expect(s.sockets).toHaveLength(1);
    ctx.advance(5_000);
    await s.chat.sync();
    expect(s.sockets).toHaveLength(2);
    // Slack asks for a fresh connection every few hours.
    s.sockets[1]?.on.onText('{"type":"disconnect","reason":"refresh_requested"}');
    s.sockets[1]?.on.onClose('late');
    await s.chat.sync();
    expect(s.sockets).toHaveLength(3);
    expect(s.chat.busy()).toBe(true);
    saveReachSettings(ctx, olive, { slack: false });
    await s.chat.sync();
    expect(s.sockets[2]?.closed).toBe(true);
    expect(slackChatStatus(ctx).connected).toBe(false);
    saveReachSettings(ctx, olive, { slack: true });
    await s.chat.sync();
    s.chat.stop();
    expect(s.sockets[3]?.closed).toBe(true);
    await s.chat.sync();
    expect(s.sockets).toHaveLength(4);
    startSlackPerson(ctx, olive);
    expect(removeSlackChat(ctx)).toMatchObject({ team: null, connected: false });
    expect(s.chat.send()).toBeNull();
  });

  it('connects to Slack only, and says what is wrong', async () => {
    const { ctx } = setup();
    const s = slack(ctx);
    await saveSlackChat(ctx, APP, s.deps);
    const evil = slack(ctx, {
      'apps.connections.open': () => Response.json({ ok: true, url: 'wss://evil.example/' }),
    });
    await evil.chat.sync();
    expect(evil.sockets).toEqual([]);
    expect(slackChatStatus(ctx).problem).toMatch(/no address/);
    const refusing = slack(ctx, {
      'chat.postMessage': () => Response.json({ ok: false, error: 'missing_scope' }),
    });
    await refusing.chat.sync();
    refusing.dm('hello');
    await vi.waitFor(() => {
      expect(slackChatStatus(ctx).problem).toMatch(/missing a permission/);
    });
  });
});

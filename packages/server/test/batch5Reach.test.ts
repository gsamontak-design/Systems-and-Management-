import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  createUser,
  getSmsAccount,
  initWorkspace,
  reachSettings,
  saveReachSettings,
  saveSmsAccount,
  takeTeamText,
  type ChatModel,
  type OutgoingSms,
} from '@sam/core';
import { tempDir } from '../../core/test/helpers.js';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { owner, teammate } from './kit.js';

const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: 'Fine.', toolCalls: [] }),
};
const texts = {
  provider: 'twilio' as const,
  accountSid: `AC${'1'.repeat(32)}`,
  authToken: 'c0ffee00c0ffee00c0ffee00c0ffee00',
  from: '+447700900000',
};
const PHONE = '+447700900123';

describe('the AI reaching further', () => {
  it('starts with everything off, and only the owner turns it on', async () => {
    const { ctx, base, ok } = await owner({ model });
    expect(await ok('aiReach')).toMatchObject({
      settings: { web: false, texts: false, slack: false, otherEngine: false, light: false },
      texts: null,
      mine: [],
      owner: true,
    });
    const admin = await teammate(ctx, base, 'admin');
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await admin('saveAiReach', { settings: { texts: true } })).toBe(403);
    expect(await viewer('saveAiReach', { settings: { light: true } })).toBe(403);
    expect(await admin('saveSlackChat', { app: {} })).toBe(403);
    expect(await admin('saveOtherEngine', { engine: {} })).toBe(403);
    expect(await viewer('webLookups')).toBe(403);
    expect(await viewer('aiReach')).toBe(200);
    await ok('saveAiReach', { settings: { texts: true } });
    expect(await admin('saveAiReach', { settings: { texts: false } })).toBe(200);
    expect(reachSettings(ctx).texts).toBe(false);
  });

  it('looks up the web from the chat, with the words checked first', async () => {
    const wiki = (() =>
      Promise.resolve(
        Response.json({
          query: {
            pages: [
              { title: 'Tulip', extract: 'A flower.', fullurl: 'https://en.wikipedia.org/wiki/T' },
            ],
          },
        }),
      )) as unknown as typeof fetch;
    // The host's address is looked up before anything is sent, so this asks for a page by number.
    const { ok, call } = await owner({ model: null, fetch: wiki });
    expect(await ok('prepareWebLookup', { question: 'How deep do tulips go?' })).toMatchObject({
      removed: [],
    });
    const lookup = { question: 'Tulips?', way: 'pages', addresses: ['http://93.184.216.34/x'] };
    expect((await call('webLookup', { lookup })).body.error?.message).toMatch(/is off/);
    await ok('saveAiReach', { settings: { web: true } });
    expect(await ok('webLookup', { lookup })).toMatchObject({ claims: [], pages: [{}] });
    expect(await ok('webLookups')).toMatchObject([
      { way: 'pages', sent: 'http://93.184.216.34/x' },
    ]);
    expect(await ok('saveWebSearchKey', { key: 'k'.repeat(30) })).toMatchObject({ hasKey: true });
    expect(await ok('saveWebSearchKey')).toMatchObject({ hasKey: false });
  });

  it('writes down speech on this Mac only', async () => {
    const listener = {
      status: () =>
        Promise.resolve({
          ready: true,
          problem: null,
          languages: [{ id: 'en_GB', installed: true }],
          best: 'en_GB',
        }),
      write: () => Promise.resolve('Who owes me money?'),
      install: () => Promise.resolve(),
    };
    const workspace = initWorkspace(tempDir('reach'), { name: 'W' });
    const { ok } = await owner({ model, listener, workspace });
    expect(await ok('aiHere')).toMatchObject({ speak: true, elsewhere: null, web: { on: false } });
    expect(await ok('speakToText', { sound: 'c291bmQ=' })).toEqual({ text: 'Who owes me money?' });
    const without = await owner({ model });
    expect(await without.ok('aiHere')).toMatchObject({ speak: false });
    expect((await without.call('speakToText', { sound: 'c291bmQ=' })).status).toBe(409);
  });

  it('confirms a phone and takes it away again', async () => {
    const sent: OutgoingSms[] = [];
    const sms = {
      send: (m: OutgoingSms) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'SM1' });
      },
    };
    const { ctx, ok, call, base } = await owner({
      model,
      channels: { email: { send: () => Promise.reject(new Error('no')) }, sms },
    });
    expect((await call('startReachPhone', { phone: PHONE })).body.error?.message).toMatch(/Twilio/);
    saveSmsAccount(ctx, texts);
    await ok('saveAiReach', { settings: { texts: true, slack: true } });
    await ok('startReachPhone', { phone: PHONE });
    const code = /\d{8}/.exec(sent[0]?.text ?? '')?.[0];
    const mine = await ok<{ id: string }[]>('confirmReachPhone', { confirmation: code });
    expect(mine).toHaveLength(1);
    // The code itself is not in the activity log.
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM audit_log').all())).not.toContain(code);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('removeReachPerson', { id: mine[0]?.id })).toBe(404);
    expect(await staff('startReachSlack')).toBe(200);
    await ok('removeReachPerson', { id: mine[0]?.id });
    expect(await ok('aiReach')).toMatchObject({ mine: [], texts: { whatsapp: false } });
    expect(await ok('removeSlackChat')).toMatchObject({ team: null });
  });

  it('checks this computer, and has ideas for pictures', async () => {
    const { ok, call } = await owner({ model });
    expect(await ok('aiComputer')).toMatchObject({ other: { on: false }, light: false });
    expect((await call('pictureIdea', { about: 'tulips' })).status).toBe(409);
    expect(await ok('removeOtherEngine')).toMatchObject({ address: null });
  });

  it('is not in the practice copy', () => {
    for (const op of ['webLookup', 'saveAiReach', 'saveSlackChat', 'saveOtherEngine']) {
      expect(NOT_IN_PRACTICE.has(op)).toBe(true);
    }
  });
});

it('answers a team member’s text in the background', async () => {
  const { ctx } = await owner();
  const sent: OutgoingSms[] = [];
  saveSmsAccount(ctx, texts);
  expect(getSmsAccount(ctx)).not.toBeNull();
  const user = createUser(ctx, {
    email: 'second@bloom.example',
    name: 'Second',
    role: 'owner',
    password: 'correct horse battery',
  });
  saveReachSettings(ctx, user, { texts: true });
  ctx.db
    .prepare("INSERT INTO reach_people VALUES ('p', ?, 'text', ?, '2026-12-03T00:00:00.000Z')")
    .run(user.id, PHONE);
  expect(takeTeamText(ctx, { from: PHONE, text: 'Hello?', via: 'sms', key: 'k' })).toBe(true);
  const background = createBackground(ctx, {
    model: 'granite4.2:8b',
    chatModel: model,
    deps: {
      makeSms: () => ({
        send: (m) => {
          sent.push(m);
          return Promise.resolve({ providerMessageId: 'SM1' });
        },
      }),
      ollama: { fetch: () => Promise.reject(new Error('not running')) },
    },
  });
  expect(background.registry).toBeInstanceOf(builtInActions().constructor);
  await background.runJob('reach');
  expect(sent).toMatchObject([{ to: PHONE, text: 'Fine.' }]);
  expect(await background.connections.aiStatus()).toMatchObject({ ready: false, elsewhere: null });
  saveReachSettings(ctx, user, { light: true });
  await background.runJob('moods');
  background.stop();
});

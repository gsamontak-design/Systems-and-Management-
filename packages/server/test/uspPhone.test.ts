import { afterEach, describe, expect, it } from 'vitest';
import {
  aiCallAddress,
  aiCallToken,
  createArticle,
  setArticlePublished,
  type ChatModel,
} from '@sam/core';
import { createCallAnswers } from '../src/phoneAi.js';
import { appWithRelay } from './batch5Relay.kit.js';

const SID = `CA${'1'.repeat(32)}`;
const from = '+447700900456';
const words = (answer: string) =>
  Promise.resolve({
    content: JSON.stringify({ found: true, usedTexts: [1], answer, words: [] }),
    toolCalls: [],
  });
const OPEN = 'We open at 9:00.';

/** The phone menu as it is kept once it is in use with the AI. */
function inUse(ctx: Parameters<typeof aiCallToken>[0]) {
  const a = createArticle(ctx, { title: 'Opening hours', body: 'We open at 9:00 on Mondays.' });
  setArticlePublished(ctx, a.id, true);
  ctx.db
    .prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('phone_menu', ?)")
    .run(JSON.stringify({ menu: { ai: { when: 'first', pageId: null, money: 5 } }, live: {} }));
}
const running: { app: { stop: () => Promise<void> } }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) await r.app.stop();
});

describe('Twilio asks the app what the AI says, through the relay', () => {
  it('reaches the AI only with the secret address, and only while it is in use', async () => {
    const k = await appWithRelay({ chatModel: { name: 'fake', chat: () => words(OPEN) } });
    running.push(k);
    // Any change of who may come in tells the relay.
    const sync = () => k.call('closeOutsideDoor', { door: 'all' });
    const url = aiCallAddress(k.ctx) ?? '';
    const ask = (more: Record<string, string> = {}, to = url) =>
      k.net(to, { method: 'POST', body: new URLSearchParams({ call: SID, from, ...more }) });
    expect((await ask()).status).toBe(404);
    inUse(k.ctx);
    await sync();
    const hello = (await (await ask()).json()) as { next: string; say: string };
    expect(hello).toMatchObject({ next: 'listen' });
    expect(hello.say).toContain('assistant of Bloom, not with a person');
    expect(await (await ask({ said: 'When do you open?' })).json()).toMatchObject({
      next: 'listen',
      say: 'We open at 9:00. Is there anything else?',
    });
    expect((await ask({}, url.slice(0, -1) + '!')).status).toBe(410);
    expect((await ask({ call: 'x' })).status).toBe(400);
    expect((await k.net(url)).status).toBe(404);
    expect(await k.call('aiCalls')).toMatchObject({
      today: 0.1,
      calls: [{ number: from, name: null, outcome: 'answered' }],
    });
    k.ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'phone_menu'").run();
    await sync();
    expect((await ask()).status).toBe(404);
  });
});

it('keeps the caller waiting while the AI thinks, and then gives that very answer', async () => {
  const k = await appWithRelay();
  running.push(k);
  inUse(k.ctx);
  let free: () => void = () => undefined;
  const model: ChatModel = {
    name: 'slow',
    chat: async () => {
      await new Promise<void>((resolve) => {
        free = resolve;
      });
      return words(OPEN);
    },
  };
  const answer = createCallAnswers(k.ctx, () => model, 20);
  const ask = async (said: string) =>
    JSON.parse(
      (
        await answer({
          path: `/call/${aiCallToken(k.ctx)}`,
          body: new URLSearchParams({ call: SID, from, said }).toString(),
        })
      ).body,
    ) as { next: string; say: string };
  expect((await ask('')).next).toBe('listen');
  expect(await ask('When do you open?')).toEqual({ next: 'wait', say: 'One moment, please.' });
  free();
  expect(await ask('When do you open?')).toMatchObject({ next: 'listen' });
});

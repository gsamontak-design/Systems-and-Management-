import { readdirSync, readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  checkAiCrowd,
  checkAiSpeed,
  KNOWN_RECEIVERS,
  withLine,
  type ChatModel,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

describe('how fast the AI is', () => {
  /** Two seconds to the first word, one more to the end. */
  let t = 0;
  const model: ChatModel = {
    name: 'fake',
    chat: async (_, options) => {
      await setImmediate();
      t += 2000;
      options?.onText?.('Hello there. How');
      t += 1000;
      return { content: 'Hello there. How are you?', toolCalls: [] };
    },
  };
  const clock = () => t;

  it('times the first word and says which computer it was', async () => {
    const { last } = await checkAiSpeed(makeCtx(), model, { clock });
    expect(last).toMatchObject({ firstWordMs: 2000, answerMs: 3000 });
    expect(last?.computer).toMatch(/, \d+ GB$/);
  });

  it('times ten people who ask at once, and keeps it beside the other figures', async () => {
    const ctx = makeCtx();
    const { crowd } = await checkAiCrowd(ctx, withLine(model, clock), { clock });
    expect(crowd?.firstWordMs).toEqual([2, 5, 8, 11, 14, 17, 20, 23, 26, 29].map((s) => s * 1000));
    expect(crowd?.answerMs).toEqual([3, 6, 9, 12, 15, 18, 21, 24, 27, 30].map((s) => s * 1000));
    expect((await checkAiSpeed(ctx, model, { clock })).crowd).toEqual(crowd);
  });
});

describe('the legal pages', () => {
  const dir = new URL('../../web/public/legal/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.html'));
  const read = (f: string) => readFileSync(new URL(f, dir), 'utf8');

  it('lead to each other, and say that no lawyer has read them', () => {
    expect(files).toHaveLength(5);
    for (const f of files) {
      const links = [...read(f).matchAll(/href="([\w-]+\.html)"/g)].map((m) => m[1]);
      expect(new Set(links), f).toEqual(new Set(files));
      expect(read(f), f).toContain('No lawyer has read it yet');
      // The app lets a page run nothing of its own.
      expect(read(f), f).not.toMatch(/<script|https?:\/\/[^"]+\.(css|js|woff)/);
    }
  });

  it('name every outside service SAM can reach', () => {
    const page = read('services.html');
    for (const who of KNOWN_RECEIVERS) expect(page, who).toContain(who);
  });
});

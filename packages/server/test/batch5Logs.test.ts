import { describe, expect, it } from 'vitest';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { ONLY_A_PERSON } from '../src/publicApi/routes.js';
import { owner, teammate } from './kit.js';

const target = {
  ...{ name: 'Watch', kind: 'otlp', url: 'https://93.184.216.34/v1/logs' },
  ...{ topics: ['changes'], withNames: false, authorization: 'Bearer very-secret' },
};

describe('sending logs', () => {
  it('is for people who may change settings, and keeps the sign-in to itself', async () => {
    const got: string[] = [];
    const fetch = (async (url: unknown, init?: RequestInit) => {
      got.push(`${String(url)} ${init?.body as string}`);
      return Promise.resolve(new Response('ok'));
    }) as typeof globalThis.fetch;
    const { ctx, base, ok } = await owner({ fetch });
    const made = await ok<{ id: string }>('saveLogTarget', { target });
    expect(await ok('testLogTarget', { id: made.id })).toEqual({ ok: true, error: null });
    expect(got[0]).toMatch(/^https:\/\/93\.184\.216\.34\/v1\/logs .*log_target\.test/);
    const listed = JSON.stringify(await ok('logTargets'));
    expect(listed).toContain('Watch');
    expect(listed).not.toContain('very-secret');
    // Nor is it in the log that is sent, or under Activity.
    const log = ctx.db
      .prepare("SELECT group_concat(summary || coalesce(details, '')) FROM audit_log")
      .pluck()
      .get();
    expect(String(log)).not.toContain('very-secret');

    const staff = await teammate(ctx, base, 'staff');
    for (const op of ['logTargets', 'saveLogTarget', 'testLogTarget', 'deleteLogTarget']) {
      expect([op, await staff(op, { id: made.id, target })]).toEqual([op, 403]);
    }
    expect(await ok('deleteLogTarget', { id: made.id })).toEqual({ deleted: true });
  });

  it('is off in a practice copy, and never for a key', () => {
    for (const op of ['saveLogTarget', 'restartLogTarget', 'testLogTarget']) {
      expect([op, NOT_IN_PRACTICE.has(op), ONLY_A_PERSON.has(op)]).toEqual([op, true, true]);
    }
  });

  it('goes out in the background', async () => {
    const { ctx, ok } = await owner();
    let sent = 0;
    const fetch = () => {
      sent += 1;
      return Promise.resolve(new Response('ok'));
    };
    const background = createBackground(ctx, { model: null, deps: { fetch } });
    await ok('saveLogTarget', { target });
    await background.runJob('logs');
    background.stop();
    expect(sent).toBe(1);
  });
});

describe('the language of someone’s screens', () => {
  it('is their own to set', async () => {
    const { ctx, base, ok, call } = await owner();
    const { user } = await ok<{ user: { id: string; language: string | null } }>('me');
    expect(user.language).toBeNull();
    await ok('setLanguage', { userId: user.id, language: 'bn' });
    expect(await ok('me')).toMatchObject({ user: { language: 'bn' } });
    expect((await call('setLanguage', { userId: user.id, language: 'xx' })).status).toBe(400);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('setLanguage', { userId: user.id, language: 'de' })).not.toBe(200);
  });
});

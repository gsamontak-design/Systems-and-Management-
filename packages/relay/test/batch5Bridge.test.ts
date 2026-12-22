import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../src/bridge.js';
import { sha256Hex } from '../src/crypto.js';
import type { SiteRequest } from '../src/site.js';

afterEach(() => {
  vi.useRealTimers();
});

/** One site's bridge, with just the store it uses. */
async function site() {
  const choices = new Map<string, string>();
  let allowed = true;
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const pullKeyHash = await sha256Hex('key');
  const store = {
    getConfig: () => ({ pullKeyHash }),
    choice: (k: string) => choices.get(k) ?? null,
    setChoice: (k: string, v: string) => choices.set(k, v),
    allowVisitor: () => Promise.resolve(allowed),
  };
  const bridge = new Bridge();
  const ask = (
    scope: 'owner' | 'public',
    method: string,
    path: string,
    body?: unknown,
    key = 'key',
  ) =>
    bridge.answer({
      scope,
      path,
      store,
      now: () => new Date(clock),
      request: new Request(`https://relay.example/s/x${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    } as unknown as SiteRequest);
  return {
    ask,
    block: () => {
      allowed = false;
    },
    later: (ms: number) => {
      clock += ms;
    },
  };
}
const message = { to: 'p'.repeat(22), box: 'b'.repeat(60) };

describe('the way between phones, online AI and the app', () => {
  it('is not there until the app says so, and only the app’s key can', async () => {
    const s = await site();
    expect(await s.ask('public', 'POST', '/phone/ask', message)).toBeNull();
    expect(await s.ask('public', 'POST', '/connect/mcp', {})).toBeNull();
    expect(
      (await s.ask('owner', 'PUT', '/outside', { phones: true, ai: false }, 'x'))?.status,
    ).toBe(401);
    expect((await s.ask('owner', 'GET', '/outside/next', undefined, 'x'))?.status).toBe(401);
    expect(await s.ask('public', 'GET', '/phone/')).toBeNull();
    expect((await s.ask('owner', 'PUT', '/outside', { phones: true }))?.status).toBe(400);
    expect((await s.ask('owner', 'PUT', '/outside', { phones: true, ai: false }))?.status).toBe(
      200,
    );
    expect((await s.ask('public', 'GET', '/phone/'))?.status).toBe(200);
    expect(await s.ask('public', 'POST', '/connect/mcp', {})).toBeNull();
  });

  it('hands each message over once and gives only its answer back', async () => {
    const s = await site();
    await s.ask('owner', 'PUT', '/outside', { phones: true, ai: true });
    expect((await s.ask('public', 'POST', '/phone/ask', { to: 'x', box: 'y' }))?.status).toBe(400);
    const waiting = s.ask('public', 'POST', '/phone/ask', message);
    await vi.waitFor(async () => {
      const r = await s.ask('owner', 'GET', '/outside/next');
      const { asks } = (await r?.json()) as { asks: { id: string; body: string }[] };
      expect(asks[0]?.body).toBe(message.box);
      const again = await s.ask('owner', 'GET', '/outside/next');
      expect(await again?.json()).toEqual({ asks: [] });
      await s.ask('owner', 'POST', '/outside/answer', {
        id: asks[0]?.id,
        status: 200,
        headers: { 'set-cookie': 'a=b', 'content-type': 'text/plain' },
        body: 'sealed',
      });
    });
    const r = await waiting;
    expect(await r?.text()).toBe('sealed');
    expect(r?.headers.get('set-cookie')).toBeNull();
    expect(r?.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('says when the computer sleeps, lets nobody flood it, and forgets when it closes', async () => {
    const s = await site();
    await s.ask('owner', 'PUT', '/outside', { phones: true, ai: true });
    vi.useFakeTimers();
    const slow = s.ask('public', 'POST', '/phone/ask', message);
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await slow)?.status).toBe(503);
    vi.useRealTimers();
    const open = s.ask('public', 'POST', '/phone/ask', message);
    await new Promise((r) => setImmediate(r));
    await s.ask('owner', 'PUT', '/outside', { phones: false, ai: true });
    expect((await open)?.status).toBe(404);
    await s.ask('owner', 'PUT', '/outside', { phones: true, ai: true });
    await s.ask('owner', 'GET', '/outside/next');
    s.later(61_000);
    expect((await s.ask('public', 'POST', '/phone/ask', message))?.status).toBe(503);
    s.block();
    expect((await s.ask('public', 'POST', '/phone/ask', message))?.status).toBe(429);
  });
});

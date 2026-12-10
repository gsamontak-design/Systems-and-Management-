import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, call, day, money, pendingCalls, personName, when } from '../src/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(status: number, body: string) {
  const fetch = vi.fn(() => Promise.resolve(new Response(body, { status })));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('the screens’ API client', () => {
  it('posts to /api/<operation> with the safety header and unwraps results', async () => {
    const fetch = answer(200, JSON.stringify({ result: { ok: 1 } }));
    expect(await call('contacts', { limit: 5 })).toEqual({ ok: 1 });
    expect(fetch).toHaveBeenCalledWith('/api/contacts', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
      body: '{"limit":5}',
    });
    answer(200, JSON.stringify({ needsSetup: true }));
    expect(await call('needsSetup')).toEqual({ needsSetup: true });
  });

  it('turns failures into readable errors', async () => {
    answer(403, JSON.stringify({ error: { message: 'Kim (viewer) is not allowed to do that' } }));
    const e = await call('createTask').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 403, message: 'Kim (viewer) is not allowed to do that' });
    answer(502, 'Bad gateway');
    await expect(call('me')).rejects.toThrow('Something went wrong (502)');
  });

  it('counts calls still waiting, including failed ones once they end', async () => {
    answer(200, '{}');
    const p = call('me');
    expect(pendingCalls()).toBe(1);
    await p;
    answer(500, 'x');
    await call('me').catch(() => undefined);
    expect(pendingCalls()).toBe(0);
  });

  it('shows money, dates and names the way people read them', () => {
    expect(money(123456, 'GBP')).toMatch(/1,234\.56/);
    expect(money(null, 'GBP')).toBe('—');
    expect(money(150, 'NOPE')).toBe('1.50 NOPE');
    expect(day(null)).toBe('—');
    expect(day('not a date')).toBe('not a date');
    expect(day('2026-12-03T10:00:00Z')).toMatch(/2026/);
    expect(when(null)).toBe('—');
    expect(when('soon')).toBe('soon');
    expect(when('2026-12-03T10:00:00Z')).toMatch(/Dec|12/);
    expect(personName({ firstName: 'Ann', lastName: 'Lee', email: 'a@b.example' })).toBe('Ann Lee');
    expect(personName({ firstName: null, lastName: '', email: 'a@b.example' })).toBe('a@b.example');
    expect(personName({ firstName: null, lastName: null, email: null })).toBe('No name');
  });
});

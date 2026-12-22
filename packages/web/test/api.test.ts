import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  call,
  day,
  money,
  moneyByCurrency,
  ownMoney,
  pendingCalls,
  personName,
  savedShowIn,
  setShowIn,
  shownCurrency,
  toShown,
  when,
} from '../src/api.js';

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

describe('show amounts in one currency', () => {
  it('converts every amount at today’s rate and asks the server for totals in it', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    const setup = {
      home: 'USD',
      rates: [
        { currency: 'EUR', rate: 0.5, day: '2026-12-01', source: 'manual' as const, updatedAt: '' },
      ],
      missing: [],
      autoUpdate: false,
      checkedAt: null,
    };
    setShowIn('JPY', setup); // no rate: stays off
    expect([shownCurrency(), savedShowIn()]).toEqual([null, null]);
    setShowIn('EUR', setup);
    expect(savedShowIn()).toBe('EUR');
    expect(toShown(1000, 'USD')).toBe(500);
    expect(toShown(1000, 'EUR')).toBeNull();
    expect(toShown(1000, 'GBP')).toBeNull();
    expect(money(1000, 'USD')).toBe(ownMoney(500, 'EUR'));
    expect(money(1000, 'GBP')).toBe(ownMoney(1000, 'GBP'));
    expect(moneyByCurrency({ USD: 1000, EUR: 100 })).toBe(ownMoney(600, 'EUR'));
    expect(moneyByCurrency({ USD: 1000, GBP: 100 })).toContain(' + ');

    const fetch = answer(200, '{}');
    await call('overview', { period: 'today' });
    await call('report', { definition: { object: 'deals' } });
    await call('report', { definition: { object: 'deals', currency: 'USD' } });
    await call('report', {});
    await call('contacts', {});
    await call('forecast', { currency: 'USD' });
    expect(
      fetch.mock.calls.map((c) => (c as unknown as [string, { body: string }])[1].body),
    ).toEqual([
      '{"period":"today","currency":"EUR"}',
      '{"definition":{"object":"deals","currency":"EUR"}}',
      '{"definition":{"object":"deals","currency":"USD"}}',
      '{}',
      '{}',
      '{"currency":"USD"}',
    ]);

    setShowIn(null, setup);
    expect([shownCurrency(), savedShowIn(), money(1000, 'USD')]).toEqual([
      null,
      null,
      ownMoney(1000, 'USD'),
    ]);
  });
});

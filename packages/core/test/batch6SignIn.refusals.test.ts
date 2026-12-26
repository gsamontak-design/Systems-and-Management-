import { expect, it } from 'vitest';
import {
  calDavCalendar,
  googleCalendar,
  microsoftCalendar,
  type OutEvent,
} from '../src/connections/calendars.js';
import {
  finishOwnFlow,
  listOwnAccounts,
  saveOwnApp,
  startOwnFlow,
  type Provider,
} from '../src/index.js';
import { GOOGLE_APP, json, MICROSOFT_APP, outsideWorld } from './fakeOutsideWorld.js';
import { makeCtx } from './helpers.js';

const event: OutEvent = {
  key: 'k1',
  title: 'Call',
  notes: null,
  place: null,
  start: '2026-12-07T10:00:00.000Z',
  end: '2026-12-07T10:30:00.000Z',
  video: false,
};
const from = new Date('2026-12-07');
const to = new Date('2026-12-08');

it.each<Provider>(['google', 'microsoft'])('says so when %s has trouble', async (provider) => {
  const ctx = makeCtx();
  const world = outsideWorld(ctx.now);
  saveOwnApp(ctx, 'google', GOOGLE_APP);
  saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
  let status = 503;
  world.handlers.push((url) =>
    /calendar|\/me\/events/.test(url.pathname) ? json({}, status) : undefined,
  );
  const start = startOwnFlow(ctx, { provider, origin: 'http://127.0.0.1:1', uses: ['calendar'] });
  const q = world.signIn(start.url, { sub: '1', email: 'sam@bloom.example' }).searchParams;
  await finishOwnFlow(ctx, { state: q.get('state'), code: q.get('code'), error: null }, world);
  const accountId = listOwnAccounts(ctx)[0]?.id ?? '';
  const open = provider === 'google' ? googleCalendar : microsoftCalendar;
  const c = open(ctx, { accountId, calendarId: 'c' }, 'UTC', world);
  const name = provider === 'google' ? /Google/ : /Microsoft/;
  await expect(c.calendars()).rejects.toThrow(name);
  await expect(c.list(from, to)).rejects.toThrow(name);
  await expect(c.get('e')).rejects.toThrow(name);
  await expect(c.create(event, true)).rejects.toThrow(name);
  await expect(c.create(event, false)).rejects.toThrow(name);
  await expect(c.update('e', event)).rejects.toThrow(name);
  await expect(c.remove('e')).rejects.toThrow(name);
  // Already gone there is no trouble at all.
  status = 404;
  expect(await c.get('e')).toBeNull();
  expect(await c.update('e', event)).toBeNull();
  await c.remove('e');
});

it('says so when a calendar server has trouble', async () => {
  const answers: (() => Response | Error)[] = [
    () => new Error('down'),
    () => new Response('', { status: 500 }),
    () => new Response(null, { status: 302, headers: { location: '/again' } }),
  ];
  for (const answer of answers) {
    const c = calDavCalendar(
      makeCtx(),
      { server: 'https://dav.shop.example', user: 'u', password: 'p', calendarId: '/c/' },
      'UTC',
      {
        fetch: () => {
          const a = answer();
          return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
        },
      },
    );
    const said = /could not be reached|answered 500|another address|There is no calendar/;
    await expect(c.calendars()).rejects.toThrow(said);
    await expect(c.list(from, to)).rejects.toThrow(said);
    await expect(c.get('https://dav.shop.example/c/e.ics')).rejects.toThrow(said);
    await expect(c.create(event, false)).rejects.toThrow(said);
    await expect(c.update('https://dav.shop.example/c/e.ics', event)).rejects.toThrow(said);
    await expect(c.remove('https://dav.shop.example/c/e.ics')).rejects.toThrow(said);
  }
});

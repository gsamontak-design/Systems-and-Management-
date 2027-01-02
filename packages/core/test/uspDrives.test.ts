import { describe, expect, it } from 'vitest';
import {
  addDayOff,
  blockTime,
  createContact,
  createFieldJob,
  createUser,
  getFieldJob,
  hasMapKey,
  listFieldJobs,
  planVisitDrives,
  saveMapKey,
  saveSettings,
  setPlace,
  setWorkWeek,
  visitDrives,
  visitTimes,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const DAY = '2026-12-07';
const KEY = 'a-made-up-key-for-geoapify';

/** A town where a degree of longitude is an hour of driving, and the river has one way over. */
function town(over: (from: number, to: number) => number | null = (a, b) => Math.abs(a - b) * 60) {
  const asked: { url: string; body: string }[] = [];
  const fetchImpl = ((url: URL, init: RequestInit) => {
    const body = init.body as string;
    asked.push({ url: url.href, body });
    const { sources } = JSON.parse(body) as { sources: { location: [number, number] }[] };
    return Promise.resolve(
      Response.json({
        sources_to_targets: sources.map((a) =>
          sources.map((b) => {
            const minutes = over(a.location[0], b.location[0]);
            return minutes === null
              ? { time: null }
              : { time: minutes * 60, distance: minutes * 1000 };
          }),
        ),
      }),
    );
  }) as unknown as typeof fetch;
  return { asked, deps: { fetch: fetchImpl, lookup: () => Promise.resolve(['93.184.216.34']) } };
}

function shop() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.test',
    postalAddress: '1 Road',
    timezone: 'Europe/London',
  });
  const user = createUser(ctx, {
    email: 'kim@bloom.test',
    name: 'Kim',
    role: 'staff',
    password: 'correct horse battery',
  });
  const visit = (title: string, lng: number | null, atTime: string | null, minutes = 60) => {
    const contactId = createContact(ctx, {
      firstName: title,
      email: `${title.replace(' ', '')}@x.test`,
    }).id;
    if (lng !== null) setPlace(ctx, { type: 'contact', id: contactId, text: `51, ${String(lng)}` });
    return createFieldJob(ctx, { title, day: DAY, atTime, minutes, contactId, userId: user.id });
  };
  return { ctx, userId: user.id, visit };
}

describe('driving times', () => {
  it('asks nobody without a key, and keeps one only when it looks like one', async () => {
    const { ctx, visit, userId } = shop();
    const a = visit('a', 0, null);
    const net = town();
    expect(await visitDrives(ctx, { day: DAY }, net.deps)).toBeNull();
    await planVisitDrives(ctx, [a.id], [a], net.deps);
    expect((await visitTimes(ctx, { day: DAY, userId }, net.deps)).drives).toBe(false);
    expect(net.asked).toEqual([]);
    expect(() => saveMapKey(ctx, 'short')).toThrow('API key');
    expect(saveMapKey(ctx, KEY)).toEqual({ hasKey: true });
    expect(saveMapKey(ctx, '')).toEqual({ hasKey: false });
    expect(hasMapKey(ctx)).toBe(false);
  });

  it('shows a day of six stops, and who is late', async () => {
    const { ctx, visit } = shop();
    saveMapKey(ctx, KEY);
    const ids = [
      visit('a', 0, '09:00'),
      visit('b', 0.5, null),
      visit('c', 1, '11:15'),
      visit('no place', null, null),
      visit('d', 1, null),
      visit('e', 2, '14:00'),
    ].map((j) => j.id);
    createFieldJob(ctx, { title: 'nobody', day: DAY });
    const net = town();
    const day = await visitDrives(ctx, { day: DAY }, net.deps);
    expect(day?.drives.map((d) => [ids.indexOf(d.id), d.minutes, d.arrives, d.late])).toEqual([
      [1, 30, '10:30', 0],
      [2, 30, '12:00', 45],
      [4, 0, '14:00', 0],
      [5, 60, '16:00', 120],
    ]);
    expect(day).toMatchObject({ minutes: 120, km: 120 });
    // Only places go out, and the same question is not asked twice.
    await visitDrives(ctx, { day: DAY }, net.deps);
    expect(net.asked).toHaveLength(1);
    expect(net.asked[0]?.url).toBe(`https://api.geoapify.com/v1/routematrix?apiKey=${KEY}`);
    expect(net.asked[0]?.body).not.toMatch(/x\.test|Bloom|Kim/);
    expect(await visitDrives(ctx, { day: '2026-12-08' }, net.deps)).toMatchObject({ drives: [] });
  });

  it('orders a day by the drive and not by how near it looks', async () => {
    const { ctx, visit } = shop();
    saveMapKey(ctx, KEY);
    // 0 and 1 are close, but the river is between them: the only bridge is at 5.
    const over = (a: number, b: number) =>
      a === b ? 0 : Math.min(a, b) === 0 && Math.max(a, b) < 5 ? 600 : Math.abs(a - b) * 10;
    const jobs = [visit('a', 0, '09:00'), visit('b', 1, null), visit('c', 5, null)];
    const r = await planVisitDrives(
      ctx,
      jobs.map((j) => j.id),
      jobs,
      town(over).deps,
    );
    expect(r.jobs.map((j) => j.title)).not.toEqual(['a', 'b', 'c']);
    expect(listFieldJobs(ctx, { day: DAY }).map((j) => j.title)).toEqual(
      r.jobs.map((j) => j.title),
    );
    const titles = r.jobs.map((j) => j.title).join('');
    expect(titles).not.toMatch(/ab|ba/);
  });

  it('offers only times someone can really be there', async () => {
    const { ctx, visit, userId } = shop();
    saveMapKey(ctx, KEY);
    visit('first', 0, '09:00');
    visit('last', 0, '13:00');
    const far = visit('far', 1, null);
    const ask = (over: object = {}) =>
      visitTimes(
        ctx,
        { day: DAY, userId, contactId: far.contactId, exceptId: far.id, ...over },
        town().deps,
      );
    const { times, drives } = await ask();
    expect(drives).toBe(true);
    // Done at ten, an hour there, an hour of work and an hour on to the last one at one.
    expect(times.filter((t) => t < '13:00')).toEqual(['11:00']);
    expect(times).toContain('15:00');
    expect(times).not.toContain('14:45');
    // Without a place the drive is not known.
    const near = await ask({ contactId: null });
    expect(near.drives).toBe(false);
    expect(near.times).toContain('10:00');
    blockTime(ctx, { userId, start: `${DAY}T11:00:00Z`, end: `${DAY}T11:30:00Z` });
    expect((await ask()).times).not.toContain('11:00');
    expect((await ask({ day: '2020-01-01' })).times).toEqual([]);
    expect((await ask({ day: '2026-12-06' })).times).toEqual([]);
    setWorkWeek(ctx, userId, Array(7).fill({ start: '18:00', end: '19:15' }));
    expect((await ask()).times).toEqual(['18:00', '18:15']);
    addDayOff(ctx, userId, { from: DAY, until: DAY });
    expect((await ask()).times).toEqual([]);
  });

  it('says what went wrong, and takes places no road goes to', async () => {
    const { ctx, visit } = shop();
    saveMapKey(ctx, KEY);
    const jobs = [visit('a', 0, '09:00'), visit('b', 1, '12:00')];
    const page = { ...town().deps, fetch: () => Promise.resolve(new Response('<p>')) };
    await expect(visitDrives(ctx, { day: DAY }, page)).rejects.toThrow('can’t read');
    const no = { ...page, fetch: () => Promise.resolve(new Response('', { status: 401 })) };
    await expect(visitDrives(ctx, { day: DAY }, no)).rejects.toThrow('did not accept the key');
    const island = town(() => null);
    expect((await visitDrives(ctx, { day: DAY }, island.deps))?.drives).toEqual([]);
    await planVisitDrives(
      ctx,
      jobs.map((j) => j.id),
      jobs,
      island.deps,
    );
    expect(getFieldJob(ctx, jobs[0]?.id ?? '').title).toBe('a');
    for (let i = 2; i < 34; i++) visit(`v${String(i)}`, i, null);
    await expect(visitDrives(ctx, { day: DAY }, island.deps)).rejects.toThrow('31 places');
  });
});

import { expect, it } from 'vitest';
import {
  awakeGaps,
  createBookingPage,
  createForm,
  createUser,
  getQuote,
  lastMorningCheck,
  listNotifications,
  listQuotes,
  morningCheck,
  noteAwake,
  saveReview,
  saveSettings,
  saveSimpleView,
  showReview,
  shownReviews,
  simpleView,
  submitForm,
  updateForm,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const owner = (ctx: ReturnType<typeof makeCtx>) =>
  createUser(ctx, {
    email: 'o@x.com',
    name: 'Ola',
    role: 'owner',
    password: 'correct horse battery',
  });

it('knows when it did not run, and says so once in the morning', () => {
  const ctx = makeCtx();
  const me = owner(ctx);
  noteAwake(ctx);
  ctx.advance(60_000);
  noteAwake(ctx);
  expect(awakeGaps(ctx)).toEqual([]);
  ctx.advance(6 * 3_600_000);
  noteAwake(ctx);
  expect(awakeGaps(ctx)).toEqual([
    { from: '2026-12-03T00:01:00.000Z', to: '2026-12-03T06:01:00.000Z', sentAfter: 0 },
  ]);
  // Too early.
  expect(morningCheck(ctx, [])).toBeNull();
  ctx.advance(3_600_000);
  expect(morningCheck(ctx, ['Daily backup'])?.problems).toEqual([
    'SAM did not run for 6 hours in the last day',
    'This did not work: Daily backup',
  ]);
  expect(morningCheck(ctx, ['Daily backup'])).toBeNull();
  expect(listNotifications(ctx, me.id).items[0]?.text).toContain('did not run for 6 hours');
  ctx.advance(2 * 86_400_000);
  expect(morningCheck(ctx, [])?.problems).toEqual([]);
  expect(lastMorningCheck(ctx)?.problems).toEqual([]);
  expect(listNotifications(ctx, me.id).items).toHaveLength(1);
});

it('keeps a short menu for each person', () => {
  const ctx = makeCtx();
  expect(simpleView(ctx, 'a')).toBeNull();
  const v = saveSimpleView(ctx, 'a', { kind: 'visits', kept: ['stock', 'money'] });
  expect(v?.pages).toEqual(['contacts', 'visits', 'quotes', 'money', 'inbox', 'reviews', 'stock']);
  expect(simpleView(ctx, 'b')).toBeNull();
  expect(saveSimpleView(ctx, 'a', null)).toBeNull();
  expect(() => saveSimpleView(ctx, 'a', { kind: 'visits', kept: ['<x>'] })).toThrow();
});

it('turns answers into a price range and a draft quote', () => {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
    timezone: 'UTC',
  });
  createBookingPage(ctx, { title: 'Visit', slug: 'visit', durationMinutes: 30 });
  const price = {
    start: 40,
    spreadPercent: 10,
    parts: [
      { field: 'rooms', is: null, amount: 20 },
      { field: 'extras', is: 'Oven', amount: 25 },
      { field: 'pets', is: 'yes', amount: -5 },
    ],
    bookingSlug: 'visit',
  };
  const form = createForm(ctx, {
    id: 'clean',
    name: 'Cleaning',
    fields: [
      { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
      { key: 'rooms', label: 'Rooms', type: 'number' },
      { key: 'extras', label: 'Extras', type: 'choices', options: ['Oven', 'Fridge'] },
      { key: 'pets', label: 'Pets', type: 'checkbox' },
    ],
    price,
  });
  const send = () =>
    submitForm(
      ctx,
      form.id,
      { email: 'a@x.com', rooms: '4', 'extras[]': 'Oven\nFridge', pets: 'yes' },
      { key: 'k1' },
    );
  send();
  send();
  const quotes = listQuotes(ctx, {});
  expect(quotes).toHaveLength(1);
  const q = getQuote(ctx, quotes[0]?.id ?? '');
  // 40 + 4 × 20 + 25 - 5 = 140, ten percent either way.
  expect(q).toMatchObject({ status: 'draft', totalCents: 14_000, title: 'Cleaning' });
  expect(q.notes).toContain('126 to 154');
  expect(q.lines[0]?.description).toContain('Extras: Oven, Fridge');
  const bad = (parts: object[]) => () =>
    updateForm(ctx, 'clean', { price: { ...price, parts: parts as never } });
  expect(bad([{ field: 'extras', is: 'Roof', amount: 1 }])).toThrow('not in the form');
  expect(bad([{ field: 'pets', is: null, amount: 1 }])).toThrow('not in the form');
});

it('shows only reviews a person picked', () => {
  const ctx = makeCtx();
  const r = saveReview(ctx, {
    site: 'google',
    author: 'Ann',
    stars: 5,
    body: 'Lovely',
    reviewedOn: '2026-12-01',
    url: null,
  });
  expect(shownReviews(ctx)).toEqual([]);
  expect(showReview(ctx, r.id, true)).toMatchObject([{ author: 'Ann', stars: 5 }]);
  expect(showReview(ctx, r.id, false)).toEqual([]);
  ctx.db.prepare("UPDATE reviews SET mail_id = 'm1' WHERE id = ?").run(r.id);
  expect(() => showReview(ctx, r.id, true)).toThrow('compare');
});

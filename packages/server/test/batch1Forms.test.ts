import { describe, expect, it } from 'vitest';
import {
  availableSlots,
  bookSlot,
  bookingCancelLink,
  createBookingPage,
  getBooking,
  receiveFormEntry,
  saveRelayConnection,
  saveSettings,
  type OutgoingEmail,
} from '@sam/core';
import { makeCtx } from '../../core/test/helpers.js';
import { createBackground } from '../src/connections.js';
import { owner, teammate } from './kit.js';

const EMAIL = { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' };
const business = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hi@bloom.example',
  postalAddress: '1 Market St',
  timezone: 'Europe/London',
};

describe('app API: website extras', () => {
  it('waiting entries, blocked senders and a form that closes', async () => {
    const { ok, call, ctx, base } = await owner();
    await ok('createForm', { form: { id: 'ask', name: 'Ask', fields: [EMAIL], closeAfter: 1 } });
    expect(await ok('blockSender', { address: '@spam.example' })).toBe('spam.example');
    expect((await call('blockSender', { address: 'no' })).status).toBe(400);
    expect(await ok('blockedSenders')).toMatchObject([{ address: 'spam.example' }]);
    receiveFormEntry(ctx, {
      formId: 'ask',
      fields: { email: 'x@spam.example' },
      at: ctx.now(),
      key: 'k1',
    });
    const [held] = await ok<{ id: string; reason: string }[]>('heldEntries');
    expect(held?.reason).toBe('blocked');

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('heldEntries')).toBe(200);
    expect(await viewer('decideHeldEntry', { id: held?.id, add: true })).toBe(403);
    expect(await viewer('blockSender', { address: 'a.example' })).toBe(403);
    expect(await viewer('unblockSender', { address: 'spam.example' })).toBe(403);
    expect(await viewer('saveReviewSettings', { settings: {} })).toBe(403);

    await ok('decideHeldEntry', { id: held?.id, add: true });
    expect(await ok('form', { id: 'ask' })).toMatchObject({ state: { closed: true, entries: 1 } });
    await ok('unblockSender', { address: 'spam.example' });
    expect(await ok('blockedSenders')).toEqual([]);
  });

  it('review requests and the tracking code', async () => {
    const { ok, ctx } = await owner();
    const settings = { on: true, url: 'https://g.example/r', after: 'job', waitDays: 1 };
    expect(await ok('reviewRequests')).toEqual({ settings: null, asked: [] });
    await ok('saveReviewSettings', { settings });
    expect(await ok('reviewRequests')).toMatchObject({ settings });
    expect(await ok('websiteTracking')).toMatchObject({ code: null, visits: 0 });
    saveRelayConnection(ctx, {
      url: 'https://relay.invalid',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    expect((await ok<{ code: string }>('websiteTracking')).code).toContain('/track.js');
  });
});

describe('a booking’s own page in the app', () => {
  it('moves it to a free time, or says that time is gone', async () => {
    const { ctx, base } = await owner();
    saveSettings(ctx, { ...business, publicBaseUrl: base });
    const page = createBookingPage(ctx, { title: 'Call', durationMinutes: 60 });
    const [s1, s2, s3] = availableSlots(ctx, page.id).map((s) => s.start);
    const book = (start: string | undefined, who: string) =>
      bookSlot(ctx, { page: page.id, start: start ?? '', name: who, email: `${who}@mail.example` });
    const b = book(s1, 'ann');
    const link = bookingCancelLink(ctx, b) ?? '';
    const html = await (await fetch(link)).text();
    expect(html).toContain('Move my booking');
    const move = (start: string | undefined, to = link) =>
      fetch(to, { method: 'POST', body: new URLSearchParams({ do: 'move', start: start ?? '' }) });
    book(s2, 'bo');
    const gone = await move(s2);
    expect(gone.status).toBe(409);
    expect(await gone.text()).toContain('just taken');
    const moved = await move(s3);
    expect(moved.status).toBe(200);
    expect(await moved.text()).toContain('Your booking is moved');
    expect(getBooking(ctx, b.id).startsAt).toBe(s3);
    await fetch(link, { method: 'POST' });
    expect(getBooking(ctx, b.id).status).toBe('cancelled');
    expect(await (await fetch(link)).text()).not.toContain('Move my booking');
    expect((await move(s2)).status).toBe(400);
  });
});

describe('the bookings job', () => {
  it('sends reminders and review requests, and runs with only texts connected', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, business);
    const mails: OutgoingEmail[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        makeSmtp: () => ({
          send: (m) => {
            mails.push(m);
            return Promise.resolve({ providerMessageId: 'p' });
          },
          verify: () => Promise.resolve(),
          close: () => undefined,
        }),
        makeSms: () => ({ send: () => Promise.resolve({ providerMessageId: 't' }) }),
        fetch: () => Promise.reject(new Error('offline in tests')),
      },
    });
    const job = () => bg.connections.status(ctx).jobs.find((j) => j.name === 'bookings');
    expect(job()?.active).toBe(false);
    const page = createBookingPage(ctx, {
      title: 'Call',
      durationMinutes: 60,
      noticeMinutes: 0,
      remindMinutes: 60,
    });
    const start = availableSlots(ctx, page.id)[0]?.start ?? '';
    const b = bookSlot(ctx, { page: page.id, start, name: 'Ann', email: 'ann@mail.example' });
    ctx.advance(Date.parse(start) - ctx.now().getTime() - 30 * 60_000);
    bg.connections.saveTexts(ctx, {
      provider: 'twilio',
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: 'b'.repeat(32),
      from: '+447700900000',
    });
    expect(job()?.active).toBe(true);
    await bg.runJob('bookings');
    expect(getBooking(ctx, b.id).remindError).toContain('Connect your mailbox');
    await bg.connections.saveMailbox(ctx, { preset: 'gmail', user: 'a@shop.test', password: 'pw' });
    await bg.runJob('bookings');
    expect(mails.map((m) => m.subject)).toEqual([
      'Confirmed: Call with Bloom',
      'Reminder: Call with Bloom',
    ]);
    expect(job()?.lastError).toBeNull();
    bg.stop();
  });
});

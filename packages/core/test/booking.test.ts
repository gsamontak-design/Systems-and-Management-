import { describe, expect, it } from 'vitest';
import { suppress } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { listTasks } from '../src/crm/activities.js';
import { findContactByEmail } from '../src/crm/contacts.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { applyRelayItem, saveRelayConnection } from '../src/relay/relay.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import {
  availableSlots,
  bookingCancelLink,
  bookingsCalendar,
  bookSlot,
  cancelBooking,
  cancelBookingByToken,
  createBookingPage,
  deleteBookingPage,
  formatBookingTime,
  getBooking,
  getBookingPage,
  getCalendarFeeds,
  listBookingPages,
  listBookings,
  publishBookingPages,
  receiveRelayBooking,
  rescheduleBooking,
  saveCalendarFeeds,
  sendBookingEmails,
  syncBusyTimes,
  updateBookingPage,
} from '../src/service/booking.js';
import { busyTimes } from '../src/service/calendar.js';
import type { Ctx } from '../src/crm/context.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

const PW = 'correct horse battery';

// The test clock starts on Thursday 3 December 2026 at midnight UTC (London is on UTC then).
function setup(extra: Record<string, unknown> = {}) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom Team',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
    publicBaseUrl: 'https://relay.example/s/site/',
    ...extra,
  });
  const page = createBookingPage(ctx, {
    title: 'Intro call',
    durationMinutes: 30,
    location: 'https://meet.example/bloom',
  });
  return { ctx, page };
}

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

function mailbox(fail = false): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      if (fail) return Promise.reject(new Error('mailbox down'));
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}

const book = (ctx: TestCtx, start: string, extra: Record<string, unknown> = {}) =>
  bookSlot(ctx, {
    page: 'intro-call',
    start,
    name: 'Ann Lee Smith',
    email: 'ann@mail.example',
    ...extra,
  });

describe('booking pages', () => {
  it('creates pages with sensible defaults and unique addresses', () => {
    const { ctx, page } = setup();
    expect(page).toMatchObject({
      slug: 'intro-call',
      durationMinutes: 30,
      bufferMinutes: 0,
      noticeMinutes: 240,
      daysAhead: 30,
      availability: null,
      active: true,
      description: null,
    });
    expect(createBookingPage(ctx, { title: 'Intro call', durationMinutes: 15 }).slug).toBe(
      'intro-call-2',
    );
    expect(
      err(() => createBookingPage(ctx, { title: 'X', slug: 'intro-call', durationMinutes: 15 }))
        .code,
    ).toBe('CONFLICT');
    expect(err(() => createBookingPage(ctx, { title: 'X', durationMinutes: 2 })).code).toBe(
      'VALIDATION',
    );
    expect(listBookingPages(ctx).map((p) => p.slug)).toEqual(['intro-call', 'intro-call-2']);
    expect(getBookingPage(ctx, page.id).slug).toBe('intro-call');
    expect(err(() => getBookingPage(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('changes and deletes pages; bookings outlive their page', () => {
    const { ctx, page } = setup();
    const changed = updateBookingPage(ctx, page.id, {
      title: 'Discovery call',
      slug: 'discovery',
      description: 'A quick chat',
      bufferMinutes: 10,
      availability: { days: [1], start: '10:00', end: '12:00' },
      active: false,
    });
    expect(changed).toMatchObject({
      title: 'Discovery call',
      slug: 'discovery',
      bufferMinutes: 10,
      availability: { days: [1], start: '10:00', end: '12:00' },
      active: false,
      location: 'https://meet.example/bloom',
    });
    const cleared = updateBookingPage(ctx, page.id, {
      availability: null,
      description: null,
      location: null,
      active: true,
    });
    expect(cleared).toMatchObject({ availability: null, description: null, location: null });
    expect(updateBookingPage(ctx, page.id, {}).active).toBe(true);
    createBookingPage(ctx, { title: 'Other', durationMinutes: 15 });
    expect(err(() => updateBookingPage(ctx, page.id, { slug: 'other' })).code).toBe('CONFLICT');
    expect(
      err(() => updateBookingPage(ctx, page.id, { active: 'yes' as unknown as boolean })).code,
    ).toBe('VALIDATION');
    const b = bookSlot(ctx, {
      page: 'discovery',
      start: '2026-12-03T09:00:00.000Z',
      name: 'Ann',
      email: 'ann@mail.example',
    });
    deleteBookingPage(ctx, page.id);
    expect(getBooking(ctx, b.id).pageId).toBeNull();
    expect(err(() => rescheduleBooking(ctx, b.id, '2026-12-04T09:00:00Z')).message).toContain(
      'deleted',
    );
  });
});

describe('free times', () => {
  it('offers the business hours on weekdays, after the notice period', () => {
    const { ctx } = setup();
    const slots = availableSlots(ctx, 'intro-call');
    expect(slots[0]).toEqual({
      start: '2026-12-03T09:00:00.000Z',
      end: '2026-12-03T09:30:00.000Z',
    });
    const days = new Set(slots.map((s) => s.start.slice(0, 10)));
    expect(days.has('2026-12-05')).toBe(false); // Saturday
    expect(slots.filter((s) => s.start.startsWith('2026-12-03'))).toHaveLength(16);
    expect(slots.at(-1)?.start.slice(0, 10)).toBe('2027-01-01');
    // Later in the day, the notice period hides the next four hours.
    ctx.advance(10 * 3_600_000);
    expect(availableSlots(ctx, 'intro-call')[0]?.start).toBe('2026-12-03T14:00:00.000Z');
  });

  it('uses the business hours, or the page’s own, and a window', () => {
    const { ctx } = setup({ businessHours: { days: [4], start: '13:00', end: '15:00' } });
    expect(
      availableSlots(ctx, 'intro-call', { to: new Date('2026-12-04T00:00:00Z') }),
    ).toHaveLength(4);
    updateBookingPage(ctx, 'intro-call', {
      availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '24:00' },
      noticeMinutes: 0,
    });
    const all = availableSlots(ctx, 'intro-call', {
      from: new Date('2026-12-04T00:00:00Z'),
      to: new Date('2026-12-05T00:00:00Z'),
    });
    expect(all).toHaveLength(48);
    expect(availableSlots(ctx, 'intro-call', { from: new Date('2027-06-01T00:00:00Z') })).toEqual(
      [],
    );
  });

  it('skips a time that a clock change jumps over', () => {
    const { ctx } = setup({ timezone: 'America/New_York' });
    updateBookingPage(ctx, 'intro-call', {
      durationMinutes: 60,
      daysAhead: 200,
      availability: { days: [0], start: '00:00', end: '24:00' },
    });
    const day = availableSlots(ctx, 'intro-call', {
      from: new Date('2027-03-14T05:00:00Z'),
      to: new Date('2027-03-15T04:00:00Z'),
    });
    // 14 March 2027 has no 02:00 in New York: 23 one-hour times.
    expect(day).toHaveLength(23);
    expect(day[2]?.start).toBe('2027-03-14T07:00:00.000Z');
  });

  it('keeps clear of busy calendar times and bookings, with the buffer', () => {
    const { ctx } = setup();
    updateBookingPage(ctx, 'intro-call', { bufferMinutes: 15 });
    ctx.db
      .prepare('INSERT INTO calendar_busy (starts_at, ends_at) VALUES (?, ?)')
      .run('2026-12-03T10:00:00.000Z', '2026-12-03T11:00:00.000Z');
    book(ctx, '2026-12-03T13:00:00.000Z');
    const thursday = availableSlots(ctx, 'intro-call', {
      to: new Date('2026-12-04T00:00:00Z'),
    }).map((s) => s.start.slice(11, 16));
    // 09:30 ends at 10:00, but the 15 minute buffer touches the busy time.
    expect(thursday).toEqual([
      '09:00',
      '11:30',
      '12:00',
      '14:00',
      '14:30',
      '15:00',
      '15:30',
      '16:00',
      '16:30',
    ]);
  });
});

describe('bookings', () => {
  it('books a free time for a new contact and takes it off the page', () => {
    const { ctx, page } = setup();
    const b = book(ctx, '2026-12-03T09:00:00+00:00', { note: '  About weddings  ' });
    expect(b).toMatchObject({
      pageId: page.id,
      title: 'Intro call',
      name: 'Ann Lee Smith',
      email: 'ann@mail.example',
      note: 'About weddings',
      location: 'https://meet.example/bloom',
      startsAt: '2026-12-03T09:00:00.000Z',
      endsAt: '2026-12-03T09:30:00.000Z',
      status: 'confirmed',
      clash: false,
    });
    const contact = findContactByEmail(ctx, 'ann@mail.example');
    expect(contact).toMatchObject({ firstName: 'Ann', lastName: 'Lee Smith', source: 'booking' });
    expect(b.contactId).toBe(contact?.id);
    expect(contactTimeline(ctx, b.contactId ?? '').items.map((e) => e.type)).toContain(
      'booking.created',
    );
    expect(availableSlots(ctx, page.id)[0]?.start).toBe('2026-12-03T09:30:00.000Z');
    expect(err(() => book(ctx, '2026-12-03T09:00:00Z')).code).toBe('CONFLICT');
    // Not on the page's rhythm, or outside the hours.
    expect(err(() => book(ctx, '2026-12-03T09:10:00Z')).code).toBe('CONFLICT');
    expect(err(() => book(ctx, '2026-12-05T09:00:00Z')).code).toBe('CONFLICT');
    expect(err(() => book(ctx, 'tomorrow')).code).toBe('VALIDATION');
    expect(listBookings(ctx)).toHaveLength(1);
    expect(err(() => getBooking(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('saves a relay booking once, and keeps one that clashes for the team to sort out', () => {
    const { ctx } = setup();
    const first = book(ctx, '2026-12-03T09:00:00Z', { sourceRef: 'relay:1' });
    expect(book(ctx, '2026-12-03T09:00:00Z', { sourceRef: 'relay:1' }).id).toBe(first.id);
    const clash = book(ctx, '2026-12-03T09:00:00Z', {
      sourceRef: 'relay:2',
      acceptClash: true,
      name: 'Bo',
      email: 'bo@mail.example',
    });
    expect(clash.clash).toBe(true);
    expect(listTasks(ctx).items[0]?.title).toContain('Booking clash: Bo');
    updateBookingPage(ctx, 'intro-call', { active: false });
    expect(err(() => book(ctx, '2026-12-03T10:00:00Z')).code).toBe('CONFLICT');
  });

  it('moves and cancels bookings', () => {
    const { ctx } = setup();
    const b = book(ctx, '2026-12-03T09:00:00Z');
    const moved = rescheduleBooking(ctx, b.id, '2026-12-03T09:30:00Z');
    expect(moved).toMatchObject({
      startsAt: '2026-12-03T09:30:00.000Z',
      endsAt: '2026-12-03T10:00:00.000Z',
    });
    // Its own old time doesn't block the move; another booking does.
    book(ctx, '2026-12-03T11:00:00Z', { email: 'bo@mail.example', name: 'Bo' });
    expect(err(() => rescheduleBooking(ctx, b.id, '2026-12-03T11:00:00Z')).code).toBe('CONFLICT');
    expect(err(() => rescheduleBooking(ctx, b.id, 'soon')).code).toBe('VALIDATION');
    const gone = cancelBooking(ctx, b.id, { reason: 'Ill' });
    expect(gone.status).toBe('cancelled');
    expect(gone.cancelledAt).not.toBeNull();
    expect(cancelBooking(ctx, b.id).status).toBe('cancelled');
    expect(err(() => rescheduleBooking(ctx, b.id, '2026-12-03T12:00:00Z')).code).toBe('CONFLICT');
    expect(availableSlots(ctx, 'intro-call')[0]?.start).toBe('2026-12-03T09:00:00.000Z');
    const types = contactTimeline(ctx, b.contactId ?? '').items.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(['booking.created', 'booking.rescheduled', 'booking.cancelled']),
    );
    expect(listBookings(ctx, { status: 'cancelled' }).map((x) => x.id)).toEqual([b.id]);
    expect(listBookings(ctx, { contactId: b.contactId ?? '' })).toHaveLength(1);
    expect(
      listBookings(ctx, {
        from: new Date('2026-12-03T10:30:00Z'),
        to: new Date('2026-12-03T12:00:00Z'),
      }),
    ).toHaveLength(1);
  });

  it('cancels from the customer’s link, which only works for real bookings', () => {
    const { ctx } = setup();
    const b = book(ctx, '2026-12-03T09:00:00Z');
    const link = bookingCancelLink(ctx, b) ?? '';
    expect(link.startsWith('https://relay.example/s/site/b/')).toBe(true);
    const token = link.slice(link.lastIndexOf('/') + 1);
    // Cancel links never count as email clicks.
    expect(recordTrackingHit(ctx, token)).toBeNull();
    expect(cancelBookingByToken(ctx, 'forged.token')).toBeNull();
    const survey = signTrackingToken(ctx, {
      kind: 'survey',
      contactId: b.contactId ?? '',
      messageId: 'm',
      survey: 'nps',
    });
    expect(cancelBookingByToken(ctx, survey)).toBeNull();
    const ghost = signTrackingToken(ctx, { kind: 'booking', contactId: 'c', messageId: 'none' });
    expect(cancelBookingByToken(ctx, ghost)).toBeNull();
    expect(cancelBookingByToken(ctx, token)?.status).toBe('cancelled');
    // Through the relay too, and twice is harmless.
    receiveRelayBooking(ctx, { cancel: token }, 'relay:9');
    applyRelayItem(ctx, 'site', {
      id: 10,
      at: '2026-12-03T00:00:00Z',
      kind: 'booking',
      data: JSON.stringify({ cancel: token }),
    });
    expect(getBooking(ctx, b.id).status).toBe('cancelled');
  });

  it('has no cancel link without a public address', () => {
    const { ctx } = setup();
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key = 'settings'").run();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    const b = book(ctx, '2026-12-03T09:00:00Z');
    expect(bookingCancelLink(ctx, b)).toBeNull();
    expect(bookingCancelLink(ctx, { ...b, contactId: null })).toBeNull();
  });

  it('saves bookings that arrive from the relay', () => {
    const { ctx } = setup();
    receiveRelayBooking(
      ctx,
      {
        slug: 'intro-call',
        start: '2026-12-03T09:00:00.000Z',
        name: 'Cy',
        email: 'cy@mail.example',
        note: ' ',
      },
      'relay:site:1',
    );
    receiveRelayBooking(
      ctx,
      {
        slug: 'intro-call',
        start: '2026-12-03T09:30:00.000Z',
        name: 'Di',
        email: 'di@mail.example',
        note: 'Hi',
      },
      'relay:site:2',
    );
    expect(listBookings(ctx).map((b) => [b.name, b.note])).toEqual([
      ['Cy', null],
      ['Di', 'Hi'],
    ]);
    expect(
      err(() => {
        receiveRelayBooking(ctx, null, 'relay:site:3');
      }).code,
    ).toBe('VALIDATION');
  });
});

describe('booking emails', () => {
  it('sends an invitation once, an update when moved and a cancellation', async () => {
    const { ctx } = setup();
    const b = book(ctx, '2026-12-03T09:00:00Z', { note: 'Bring photos' });
    const mail = mailbox();
    expect(await sendBookingEmails(ctx, mail)).toEqual({ sent: 1, failed: 0 });
    expect(await sendBookingEmails(ctx, mail)).toEqual({ sent: 0, failed: 0 });
    const first = mail.sent[0];
    expect(first?.to).toBe('ann@mail.example');
    expect(first?.subject).toBe('Confirmed: Intro call with Bloom');
    expect(first?.text).toContain('Thursday 3 December 2026, 09:00 (Europe/London)');
    expect(first?.text).toContain('Where: https://meet.example/bloom');
    expect(first?.text).toContain('Need to cancel? https://relay.example/s/site/b/');
    expect(first?.calendar?.method).toBe('REQUEST');
    expect(first?.calendar?.content).toContain(`UID:${b.id}@sam`);
    expect(first?.calendar?.content).toContain('DESCRIPTION:Bring photos');
    expect(
      busyTimes(first?.calendar?.content ?? '', new Date('2026-12-01'), new Date('2026-12-31')),
    ).toHaveLength(1);
    rescheduleBooking(ctx, b.id, '2026-12-03T10:00:00Z');
    await sendBookingEmails(ctx, mail);
    expect(mail.sent[1]?.subject).toBe('Updated: Intro call with Bloom');
    expect(mail.sent[1]?.calendar?.content).toContain('SEQUENCE:1');
    cancelBooking(ctx, b.id);
    await sendBookingEmails(ctx, mail);
    expect(mail.sent[2]?.subject).toBe('Cancelled: Intro call with Bloom');
    expect(mail.sent[2]?.calendar?.method).toBe('CANCEL');
    expect(mail.sent[2]?.text).not.toContain('Need to cancel');
    expect(mail.sent[2]?.text).not.toContain('Where:');
    expect(mail.sent[2]?.messageId).toBe(`${b.id}.2`);
  });

  it('retries after a failed send, and gives up on addresses that can’t be emailed', async () => {
    const { ctx } = setup({ replyTo: 'help@bloom.example' });
    updateBookingPage(ctx, 'intro-call', { location: null });
    const b = book(ctx, '2026-12-03T09:00:00Z');
    expect(await sendBookingEmails(ctx, mailbox(true))).toEqual({ sent: 0, failed: 1 });
    expect(getBooking(ctx, b.id).notifyError).toBe('mailbox down');
    const mail = mailbox();
    expect(await sendBookingEmails(ctx, mail)).toEqual({ sent: 1, failed: 0 });
    expect(getBooking(ctx, b.id).notifyError).toBeNull();
    expect(mail.sent[0]?.replyTo).toBe('help@bloom.example');
    expect(mail.sent[0]?.text).not.toContain('Where:');

    const bo = book(ctx, '2026-12-03T10:00:00Z', { email: 'bo@mail.example', name: 'Bo' });
    suppress(ctx, 'email', 'bo@mail.example', 'hard_bounce');
    const cy = book(ctx, '2026-12-03T11:00:00Z', { email: 'cy@mail.example', name: 'Cy' });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(cy.contactId);
    expect(await sendBookingEmails(ctx, mail)).toEqual({ sent: 0, failed: 2 });
    expect(getBooking(ctx, bo.id).notifyError).toContain('do-not-send');
    expect(getBooking(ctx, cy.id).notifyError).toBe('the contact was deleted');
    expect(await sendBookingEmails(ctx, mail)).toEqual({ sent: 0, failed: 0 });
  });

  it('needs the business details', async () => {
    const ctx = makeCtx();
    await expect(sendBookingEmails(ctx, mailbox())).rejects.toThrow('business details');
  });

  it('formats times in the business’s zone, even an unknown one', () => {
    expect(formatBookingTime('2026-12-03T09:00:00Z', 'Asia/Tokyo')).toBe(
      'Thursday 3 December 2026, 18:00 (Asia/Tokyo)',
    );
    expect(formatBookingTime('2026-12-03T09:00:00Z', 'Not/AZone')).toBe(
      'Thursday 3 December 2026, 09:00 (Not/AZone)',
    );
  });

  it('lists bookings as a calendar the team can add', () => {
    const { ctx } = setup();
    book(ctx, '2026-12-03T09:00:00Z', { note: 'Weddings' });
    const gone = book(ctx, '2026-12-03T10:00:00Z', { email: 'bo@mail.example', name: 'Bo' });
    cancelBooking(ctx, gone.id);
    const ics = bookingsCalendar(ctx);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(ics).toContain('SUMMARY:Intro call: Ann Lee Smith');
    expect(ics).not.toContain('METHOD:');
    expect(busyTimes(ics, new Date('2026-12-01'), new Date('2026-12-31'))).toHaveLength(1);
    const empty = makeCtx();
    expect(bookingsCalendar(empty)).toBe(
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SAM//Bookings//EN\r\nEND:VCALENDAR\r\n',
    );
  });
});

describe('the business’s own calendars', () => {
  const ics = (start: string) =>
    `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART:${start}\r\nDURATION:PT1H\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

  it('saves private calendar links (webcal too, never plain http)', () => {
    const { ctx } = setup();
    expect(getCalendarFeeds(ctx)).toEqual([]);
    expect(saveCalendarFeeds(ctx, [' webcal://p.example/cal.ics ', 'https://q.example/a'])).toEqual(
      ['https://p.example/cal.ics', 'https://q.example/a'],
    );
    expect(getCalendarFeeds(ctx)).toHaveLength(2);
    expect(err(() => saveCalendarFeeds(ctx, ['http://p.example/cal.ics'])).code).toBe('VALIDATION');
  });

  it('copies busy times in, and keeps the old ones when no calendar can be read', async () => {
    const { ctx } = setup();
    saveCalendarFeeds(ctx, ['https://good.example/secret-123', 'https://bad.example/secret-456']);
    let good = ics('20261203T090000Z');
    const fake = ((url: string) => {
      if (url.startsWith('https://good.example')) {
        return Promise.resolve(new Response(good, { status: 200 }));
      }
      return Promise.resolve(new Response('nope', { status: 404 }));
    }) as unknown as typeof fetch;
    const first = await syncBusyTimes(ctx, fake);
    expect(first).toEqual({
      busy: 1,
      failed: [{ url: 'bad.example', reason: 'the calendar answered 404' }],
    });
    expect(availableSlots(ctx, 'intro-call')[0]?.start).toBe('2026-12-03T10:00:00.000Z');
    good = 'not a calendar';
    const second = await syncBusyTimes(ctx, fake);
    expect(second.busy).toBe(1);
    expect(second.failed.map((f) => f.reason)).toEqual([
      'this is not a calendar link',
      'the calendar answered 404',
    ]);
    good = 'BEGIN:VCALENDAR'.padEnd(11 * 1024 * 1024, ' ');
    expect((await syncBusyTimes(ctx, fake)).failed[0]?.reason).toBe('the calendar is too big');
    const throwing = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const failing = (() => Promise.reject('weird')) as unknown as typeof fetch;
    saveCalendarFeeds(ctx, ['https://good.example/secret-123']);
    expect((await syncBusyTimes(ctx, throwing)).failed[0]?.reason).toBe('offline');
    expect((await syncBusyTimes(ctx, failing)).failed[0]?.reason).toBe('weird');
    // With no calendars at all, nothing is busy any more.
    saveCalendarFeeds(ctx, []);
    expect(await syncBusyTimes(ctx)).toEqual({ busy: 0, failed: [] });
  });
});

describe('publishing booking pages', () => {
  it('sends active pages with their free times, labelled in the business’s zone', async () => {
    const { ctx } = setup();
    await expect(publishBookingPages(ctx)).rejects.toThrow('not connected');
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'samr_abcdefghijklmnopqrstuvwxyz',
    });
    createBookingPage(ctx, { title: 'Hidden', durationMinutes: 60 });
    updateBookingPage(ctx, 'hidden', { active: false });
    let sent: {
      url: string;
      body: { timeZone: string; pages: { slug: string; slots: unknown[] }[] };
    } | null = null;
    let status = 200;
    const fake = ((url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(init.body as string) as never };
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'too big' } }), { status }),
      );
    }) as unknown as typeof fetch;
    const result = await publishBookingPages(ctx, fake);
    expect(result.pages).toBe(1);
    expect(result.slots).toBeGreaterThan(100);
    const body = sent as unknown as {
      url: string;
      body: { timeZone: string; pages: { slug: string; slots: unknown[] }[] };
    };
    expect(body.url).toBe('https://relay.example/v1/sites/site_abcdefghijklmnop/booking');
    expect(body.body.timeZone).toBe('Europe/London');
    expect(body.body.pages[0]?.slug).toBe('intro-call');
    expect(body.body.pages[0]?.slots[0]).toEqual({
      start: '2026-12-03T09:00:00.000Z',
      day: 'Thursday 3 December',
      time: '09:00',
    });
    status = 413;
    await expect(publishBookingPages(ctx, fake)).rejects.toThrow('too big');
    const bare = (() =>
      Promise.resolve(new Response('', { status: 500 }))) as unknown as typeof fetch;
    await expect(publishBookingPages(ctx, bare)).rejects.toThrow('500');
  });
});

describe('booking pages shared by the team', () => {
  it('shares bookings out in turn, and the host looks after new customers', () => {
    const { ctx, page } = setup();
    const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
    const kim = createUser(asSam, {
      email: 'kim@bloom.example',
      name: 'Kim',
      role: 'staff',
      password: PW,
    });
    expect(page.hostIds).toEqual([]);
    expect(() => updateBookingPage(ctx, page.id, { hostIds: ['nobody'] })).toThrow(
      'people on the team',
    );
    const shared = updateBookingPage(ctx, page.id, { hostIds: [sam.id, kim.id, sam.id] });
    expect(shared.hostIds).toEqual([sam.id, kim.id]);
    // Other changes keep the hosts.
    expect(updateBookingPage(ctx, page.id, { durationMinutes: 30 }).hostIds).toEqual([
      sam.id,
      kim.id,
    ]);

    const a = book(ctx, '2026-12-07T09:00:00.000Z');
    const b = book(ctx, '2026-12-07T10:00:00.000Z', { name: 'Bo', email: 'bo@mail.example' });
    ctx.advance(1000);
    const c = book(ctx, '2026-12-07T11:00:00.000Z', { name: 'Cy', email: 'cy@mail.example' });
    expect([a.hostId, b.hostId, c.hostId]).toEqual([sam.id, kim.id, sam.id]);
    expect(findContactByEmail(ctx, 'bo@mail.example')?.ownerId).toBe(kim.id);
    // Ann already belongs to Sam; her next booking with Kim does not change that.
    ctx.advance(1000);
    const d = book(ctx, '2026-12-07T12:00:00.000Z');
    expect(d.hostId).toBe(kim.id);
    expect(findContactByEmail(ctx, 'ann@mail.example')?.ownerId).toBe(sam.id);

    // Someone who can no longer sign in is skipped.
    setUserDisabled(asSam, kim.id, true);
    ctx.advance(1000);
    expect(book(ctx, '2026-12-07T13:00:00.000Z', { email: 'di@mail.example' }).hostId).toBe(sam.id);
    // Without hosts, bookings go to the business as a whole.
    updateBookingPage(ctx, page.id, { hostIds: [] });
    ctx.advance(1000);
    expect(book(ctx, '2026-12-07T14:00:00.000Z', { email: 'ed@mail.example' }).hostId).toBeNull();
    expect(
      createBookingPage(ctx, { title: 'Demo', durationMinutes: 15, hostIds: [sam.id] }).hostIds,
    ).toEqual([sam.id]);
  });
});

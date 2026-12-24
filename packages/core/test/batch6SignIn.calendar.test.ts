import { beforeEach, describe, expect, it } from 'vitest';
import {
  availableSlots,
  bookSlot,
  calendarAsks,
  calendarChoices,
  calendarState,
  cancelBooking,
  createBookingPage,
  createContact,
  createGathering,
  decideCalendarAsk,
  disconnectCalendar,
  disconnectOwnAccount,
  finishOwnFlow,
  getBooking,
  getBookingPage,
  getGathering,
  signUpGuest,
  listGuests,
  removeZoom,
  rescheduleBooking,
  saveCalendar,
  saveOwnApp,
  saveSettings,
  saveZoom,
  sendBookingEmails,
  setCalendarDetails,
  startOwnFlow,
  syncOutside,
  takeZoomAttendance,
  updateBookingPage,
  videoChoices,
  zoomStatus,
  type BookingPage,
  type OutgoingEmail,
  type Provider,
} from '../src/index.js';
import { CLOUD, calDavFake, googleFake, microsoftFake, ZOOM, zoomFake } from './fakeCalendars.js';
import { GOOGLE_APP, MICROSOFT_APP, outsideWorld, type World } from './fakeOutsideWorld.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let world: World;
let page: BookingPage;
// The test clock starts on Thursday 3 December 2026 at midnight UTC.
const ten = '2026-12-07T10:00:00.000Z';
const two = '2026-12-07T14:00:00.000Z';
beforeEach(() => {
  ctx = makeCtx();
  world = outsideWorld(ctx.now);
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
  });
  saveOwnApp(ctx, 'google', GOOGLE_APP);
  saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
  page = createBookingPage(ctx, { title: 'Intro call', durationMinutes: 30 });
});
const sync = () => syncOutside(ctx, world);
const book = (startsAt = ten, name = 'Kim Lee', pageId = page.id) =>
  bookSlot(ctx, {
    page: pageId,
    start: startsAt,
    name,
    email: `${name.split(' ')[0] ?? ''}@x.example`,
  });
async function account(provider: Provider) {
  const start = startOwnFlow(ctx, {
    provider,
    origin: 'http://127.0.0.1:4321',
    uses: ['calendar'],
  });
  const q = world.signIn(start.url, { sub: 'ann', email: 'ann@bloom.example' }).searchParams;
  await finishOwnFlow(ctx, { state: q.get('state'), code: q.get('code'), error: null }, world);
  return ctx.db
    .prepare('SELECT id FROM own_accounts WHERE provider = ?')
    .pluck()
    .get(provider) as string;
}
async function connect(provider: Provider, details = 'title') {
  const input = { kind: 'own', accountId: await account(provider) };
  const [first] = await calendarChoices(ctx, input, world);
  return saveCalendar(ctx, input, { calendarId: first?.id, details }, world);
}
const mails: OutgoingEmail[] = [];
const mail = {
  name: 'fake',
  send: (m: OutgoingEmail) => {
    mails.push(m);
    return Promise.resolve({ messageId: `m${String(mails.length)}` });
  },
};
const sendMails = async () => {
  mails.length = 0;
  await sendBookingEmails(ctx, mail as never);
  return mails.map((m) => `${m.subject}\n${m.text}`);
};

describe('a Google calendar', () => {
  it('gets each booking once, changes it, and takes it away', async () => {
    const g = googleFake(world);
    expect(await connect('google')).toMatchObject({ connected: true, name: 'Work', problem: null });
    const b = book();
    await sync();
    const [e] = [...g.events.values()];
    expect(e).toMatchObject({ summary: 'Intro call', start: { dateTime: ten } });
    // Who booked stays in SAM unless the owner chose otherwise.
    expect(JSON.stringify(e)).not.toMatch(/Kim|x\.example/);
    const before = world.calls.length;
    await sync();
    expect(world.calls.slice(before).every((c) => c.method === 'GET')).toBe(true);
    setCalendarDetails(ctx, 'full');
    rescheduleBooking(ctx, b.id, two);
    await sync();
    expect(g.events.size).toBe(1);
    expect([...g.events.values()][0]).toMatchObject({
      summary: 'Intro call: Kim Lee',
      start: { dateTime: two },
      description: expect.stringMatching(/kim@x\.example/i) as string,
    });
    cancelBooking(ctx, b.id);
    await sync();
    expect([...g.events.values()][0]?.status).toBe('cancelled');
    expect(calendarState(ctx)).toMatchObject({ problem: null, account: 'ann@bloom.example' });
  });

  it('makes no second event when an answer got lost', async () => {
    const g = googleFake(world);
    await connect('google');
    book();
    g.loseAnswer = true;
    await expect(sync()).rejects.toThrow(/503/);
    expect(calendarState(ctx).problem).toMatch(/503/);
    g.loseAnswer = false;
    await sync();
    expect(g.events.size).toBe(1);
    expect(calendarState(ctx).problem).toBeNull();
    expect(calendarState(ctx).checkedAt).not.toBeNull();
  });

  it('keeps other events there busy, but not its own, free or declined ones', async () => {
    const g = googleFake(world);
    await connect('google');
    const event = (id: string, h: number, more = {}) =>
      g.events.set(id, {
        id,
        start: { dateTime: `2026-12-07T${String(h)}:00:00Z` },
        end: { dateTime: `2026-12-07T${String(h + 1)}:00:00Z` },
        ...more,
      });
    event('dentist', 11);
    event('birthday', 12, { transparency: 'transparent' });
    event('no', 13, { attendees: [{ self: true, responseStatus: 'declined' }] });
    event('broken', 15, { start: { dateTime: 'soon' } });
    g.events.set('day', { id: 'day', start: { date: '2026-12-08' }, end: { date: '2026-12-09' } });
    book();
    await sync();
    const busy = ctx.db.prepare('SELECT starts_at FROM calendar_busy ORDER BY 1').pluck().all();
    expect(busy).toEqual(['2026-12-07T11:00:00.000Z', '2026-12-08T00:00:00.000Z']);
    const free = availableSlots(ctx, page.id).map((s) => s.start);
    expect(free).not.toContain('2026-12-07T11:00:00.000Z');
    expect(free).toContain('2026-12-07T12:00:00.000Z');
    disconnectCalendar(ctx);
    expect(ctx.db.prepare('SELECT count(*) FROM calendar_busy').pluck().get()).toBe(0);
    expect(calendarState(ctx)).toMatchObject({ connected: false, account: null });
  });

  it('asks a person when a booking is moved or deleted there; the customer waits for that', async () => {
    const g = googleFake(world);
    await connect('google');
    const b = book();
    await sync();
    await sendMails();
    const [id = '', e = {}] = [...g.events][0] ?? [];
    g.events.set(id, { ...e, start: { dateTime: two }, end: { dateTime: two } });
    await sync();
    await sync();
    expect(getBooking(ctx, b.id).startsAt).toBe(ten);
    expect(await sendMails()).toEqual([]);
    const [ask] = calendarAsks(ctx);
    expect(ask).toMatchObject({ asks: 'moved', people: ['Kim Lee'], startsAt: ten, newStart: two });
    // No: it goes back to where it was.
    decideCalendarAsk(ctx, ask?.id ?? '', false);
    expect(() => {
      decideCalendarAsk(ctx, ask?.id ?? '', true);
    }).toThrow(/settled already/);
    await sync();
    expect(g.events.get(id)?.start).toEqual({ dateTime: ten });
    expect(calendarAsks(ctx)).toEqual([]);
    // Yes: the booking moves, and the customer hears of it.
    g.events.set(id, { ...e, start: { dateTime: two }, end: { dateTime: two } });
    await sync();
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', true);
    expect(getBooking(ctx, b.id).startsAt).toBe(two);
    expect(await sendMails()).toHaveLength(1);
    await sync();
    expect(calendarAsks(ctx)).toEqual([]);
    // Deleted there: put back first, then really cancelled.
    g.events.delete(id);
    await sync();
    expect(calendarAsks(ctx)).toMatchObject([{ asks: 'deleted', newStart: null }]);
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', false);
    await sync();
    const [back = ''] = [...g.events.keys()];
    expect(back).not.toBe(id);
    g.events.delete(back);
    await sync();
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', true);
    expect(getBooking(ctx, b.id).status).toBe('cancelled');
    await sync();
    expect(g.events.size).toBe(0);
  });

  it('lets a change in SAM win over an older one there, and refuses a time in the past', async () => {
    const g = googleFake(world);
    await connect('google');
    const b = book();
    await sync();
    const [id = '', e = {}] = [...g.events][0] ?? [];
    g.events.set(id, { ...e, start: { dateTime: '2026-12-01T10:00:00Z' } });
    await sync();
    const ask = calendarAsks(ctx)[0]?.id ?? '';
    expect(() => {
      decideCalendarAsk(ctx, ask, true);
    }).toThrow(/in the past/);
    // Changing what the event shows does not lose the question.
    setCalendarDetails(ctx, 'name');
    await sync();
    expect(calendarAsks(ctx)).toHaveLength(1);
    rescheduleBooking(ctx, b.id, two);
    expect(calendarAsks(ctx)).toEqual([]);
    await sync();
    expect(g.events.get(id)?.start).toEqual({ dateTime: two });
    // Once it has begun, there is nothing to ask any more.
    g.events.set(id, { ...e, start: { dateTime: ten } });
    await sync();
    ctx.advance(5 * 86_400_000);
    await sync();
    expect(calendarAsks(ctx)).toEqual([]);
  });

  it('puts a class in once, with how many booked, and moves everybody together', async () => {
    const g = googleFake(world);
    await connect('google', 'name');
    const yoga = createBookingPage(ctx, { title: 'Yoga', durationMinutes: 60, capacity: 5 });
    const a = book(ten, 'Kim Lee', yoga.id);
    const b = book(ten, 'Joe Fox', yoga.id);
    await sync();
    expect([...g.events.values()]).toMatchObject([
      { summary: 'Yoga (2 booked): Kim Lee, Joe Fox' },
    ]);
    const move = async () => {
      const [id = '', e = {}] = [...g.events].find(([, x]) => x.status !== 'cancelled') ?? [];
      g.events.set(id, { ...e, start: { dateTime: two }, end: { dateTime: two } });
      await sync();
      decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', true);
      await sync();
    };
    await move();
    expect([a, b].map((x) => getBooking(ctx, x.id).startsAt)).toEqual([two, two]);
    expect([...g.events.values()].filter((e) => e.status !== 'cancelled')).toHaveLength(1);
    // Moved onto a class that is there already: they join it.
    const c = book(ten, 'Ada Ray', yoga.id);
    await sync();
    const old = [...g.events].find(
      ([, e]) => (e.start as { dateTime: string }).dateTime === ten,
    ) ?? ['', {}];
    g.events.set(old[0], { ...old[1], start: { dateTime: two } });
    await sync();
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', true);
    await sync();
    expect(getBooking(ctx, c.id).startsAt).toBe(two);
    expect([...g.events.values()].filter((e) => e.status !== 'cancelled')).toMatchObject([
      { summary: 'Yoga (3 booked): Kim Lee, Joe Fox, Ada Ray' },
    ]);
  });

  it('carries the business’s events too', async () => {
    const g = googleFake(world);
    await connect('google');
    const open = createGathering(ctx, {
      name: 'Open day',
      startsAt: ten,
      endsAt: two,
      place: 'The shop',
    });
    const talk = createGathering(ctx, { name: 'Talk', startsAt: ten });
    await sync();
    expect(g.events.size).toBe(2);
    for (const [id, e] of g.events) {
      if (e.summary === 'Open day') g.events.set(id, { ...e, start: { dateTime: two } });
      else g.events.delete(id);
    }
    await sync();
    for (const a of calendarAsks(ctx)) decideCalendarAsk(ctx, a.id, true);
    expect(getGathering(ctx, open.id)).toMatchObject({
      startsAt: two,
      endsAt: '2026-12-07T18:00:00.000Z',
    });
    expect(getGathering(ctx, talk.id).cancelledAt).not.toBeNull();
  });

  it('makes a Google Meet link that reaches the customer, and tells them when it came late', async () => {
    const g = googleFake(world);
    expect(() => updateBookingPage(ctx, page.id, { video: 'calendar' })).toThrow(
      /Connect a Google/,
    );
    await connect('google');
    expect(videoChoices(ctx)).toEqual({ calendar: 'Google Meet', zoom: false });
    updateBookingPage(ctx, page.id, { video: 'calendar' });
    const b = book();
    expect(await sendMails()).toEqual([]);
    await sync();
    expect(getBooking(ctx, b.id)).toMatchObject({ location: 'https://meet.google.com/abc' });
    expect((await sendMails())[0]).toContain('https://meet.google.com/abc');
    rescheduleBooking(ctx, b.id, two);
    await sync();
    expect((await sendMails())[0]).toContain('https://meet.google.com/abc');
    g.lateLink = true;
    book(ten, 'Joe Fox');
    await sync();
    expect(await sendMails()).toEqual([]);
    ctx.advance(31 * 60_000);
    expect(await sendMails()).toHaveLength(1);
    g.lateLink = false;
    await sync();
    await sync();
    expect((await sendMails())[0]).toContain('https://meet.google.com/abc');
    disconnectCalendar(ctx);
    expect(getBookingPage(ctx, page.id).video).toBeNull();
  });

  it('will not let the account go while the calendar uses it, and knows its events again', async () => {
    const g = googleFake(world);
    await connect('google');
    const id = await account('google');
    await expect(disconnectOwnAccount(ctx, id, world)).rejects.toThrow(/calendar uses/);
    book();
    await sync();
    disconnectCalendar(ctx);
    expect(() => setCalendarDetails(ctx, 'full')).toThrow(/Connect a calendar/);
    await sync();
    await connect('google');
    await sync();
    expect(g.events.size).toBe(1);
    await expect(
      saveCalendar(
        ctx,
        { kind: 'own', accountId: id },
        { calendarId: 'x', details: 'title' },
        world,
      ),
    ).rejects.toThrow(/Choose one/);
  });
});

describe('a Microsoft calendar', () => {
  it('does the same, with a Teams link, and finds an event whose answer got lost', async () => {
    const m = microsoftFake(world);
    await connect('microsoft');
    expect(calendarState(ctx)).toMatchObject({ kind: 'microsoft', name: 'Calendar' });
    updateBookingPage(ctx, page.id, { video: 'calendar' });
    const b = book();
    m.loseAnswer = true;
    await expect(sync()).rejects.toThrow(/504/);
    m.loseAnswer = false;
    await sync();
    expect(m.events.size).toBe(1);
    expect(getBooking(ctx, b.id).location).toMatch(/^https:\/\/teams\.microsoft\.com/);
    rescheduleBooking(ctx, b.id, two);
    await sync();
    expect([...m.events.values()][0]?.start).toEqual({
      dateTime: '2026-12-07T14:00:00',
      timeZone: 'UTC',
    });
    m.events.set('away', {
      id: 'away',
      isAllDay: true,
      start: { dateTime: '2026-12-09T00:00:00.0000000' },
      end: { dateTime: '2026-12-10T00:00:00.0000000' },
    });
    m.events.set('free', {
      id: 'free',
      showAs: 'free',
      start: { dateTime: '2026-12-10T10:00:00' },
      end: { dateTime: '2026-12-10T11:00:00' },
    });
    await sync();
    expect(ctx.db.prepare('SELECT starts_at FROM calendar_busy').pluck().all()).toEqual([
      '2026-12-09T00:00:00.000Z',
    ]);
    m.events.delete('ms1');
    await sync();
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', false);
    await sync();
    expect(m.events.has('ms2')).toBe(true);
    cancelBooking(ctx, b.id);
    await sync();
    expect([...m.events.keys()].sort()).toEqual(['away', 'free']);
  });
});

describe('an iCloud (CalDAV) calendar', () => {
  it('finds the calendars, follows iCloud to its own servers, and keeps bookings there', async () => {
    const c = calDavFake(world);
    const list = await calendarChoices(ctx, CLOUD, world);
    expect(list).toEqual([
      { id: 'https://p12-caldav.icloud.com/123/calendars/home/', name: 'Home & work' },
    ]);
    await saveCalendar(ctx, CLOUD, { calendarId: list[0]?.id, details: 'name' }, world);
    expect(videoChoices(ctx).calendar).toBeNull();
    const b = book();
    await sync();
    const [path = '', ics = ''] = [...c.events][0] ?? [];
    expect(ics).toContain('SUMMARY:Intro call: Kim Lee');
    expect(ics).toContain('DTSTART:20261207T100000Z');
    expect(ics).not.toContain('ATTENDEE');
    c.events.set(
      '/123/calendars/home/x.ics',
      ics.replace(/UID:.*/, 'UID:x').replace(/T10/g, 'T12'),
    );
    await sync();
    expect(ctx.db.prepare('SELECT count(*) FROM calendar_busy').pluck().get()).toBe(1);
    c.events.set(path, ics.replace('T100000Z', 'T110000Z').replace('T103000Z', 'T113000Z'));
    await sync();
    expect(calendarAsks(ctx)).toMatchObject([{ newStart: '2026-12-07T11:00:00.000Z' }]);
    decideCalendarAsk(ctx, calendarAsks(ctx)[0]?.id ?? '', false);
    await sync();
    expect(c.events.get(path)).toContain('T100000Z');
    c.events.delete(path);
    await sync();
    expect(calendarAsks(ctx)).toMatchObject([{ asks: 'deleted' }]);
    cancelBooking(ctx, b.id);
    await sync();
    expect([...c.events.keys()]).toEqual(['/123/calendars/home/x.ics']);
  });

  it('says what is wrong, and never takes the password to another company', async () => {
    const c = calDavFake(world);
    await expect(calendarChoices(ctx, { ...CLOUD, password: 'no' }, world)).rejects.toThrow(
      /app-specific password/,
    );
    await expect(
      calendarChoices(ctx, { ...CLOUD, server: 'http://x.example' }, world),
    ).rejects.toThrow(/address of the calendar/);
    c.sendTo = 'https://evil.example';
    await expect(calendarChoices(ctx, CLOUD, world)).rejects.toThrow(/another server/);
    expect(world.calls.some((x) => x.url.includes('evil'))).toBe(false);
    c.home = false;
    await expect(calendarChoices(ctx, CLOUD, world)).rejects.toThrow(/no calendars/);
    c.principal = false;
    await expect(calendarChoices(ctx, CLOUD, world)).rejects.toThrow(/no calendar \(CalDAV\)/);
    world.down = true;
    await expect(calendarChoices(ctx, CLOUD, world)).rejects.toThrow(/could not be reached/);
  });
});

describe('Zoom', () => {
  it('makes a meeting for each booking, once, and follows a moved one', async () => {
    const z = zoomFake(world);
    await expect(saveZoom(ctx, { ...ZOOM, secret: 'wrong-one' }, world)).rejects.toThrow(
      /does not accept/,
    );
    expect(() => updateBookingPage(ctx, page.id, { video: 'zoom' })).toThrow(/Connect Zoom/);
    expect(await saveZoom(ctx, ZOOM, world)).toEqual({ connected: true });
    updateBookingPage(ctx, page.id, { video: 'zoom' });
    const b = book();
    z.loseAnswer = true;
    await expect(sync()).rejects.toThrow(/Zoom answered 500/);
    z.loseAnswer = false;
    await sync();
    expect(z.meetings.size).toBe(1);
    expect(getBooking(ctx, b.id).location).toMatch(/^https:\/\/us02web\.zoom\.us\/j\/8/);
    rescheduleBooking(ctx, b.id, two);
    await sync();
    const [meeting] = [...z.meetings.values()];
    expect(meeting).toMatchObject({ start_time: '2026-12-07T14:00:00Z', duration: 30 });
    expect(JSON.stringify(meeting)).not.toMatch(/Kim/);
    z.meetings.clear();
    rescheduleBooking(ctx, b.id, ten);
    await sync();
    expect(z.meetings.size).toBe(1);
    cancelBooking(ctx, b.id);
    await sync();
    expect(z.meetings.size).toBe(0);
    // A link to somewhere else is never passed on.
    z.link = 'https://evil.example/';
    const other = book();
    await sync();
    expect(getBooking(ctx, other.id).videoUrl).toBeNull();
    z.refuse = { code: 4711, message: 'Invalid access token, does not contain scopes' };
    rescheduleBooking(ctx, other.id, two);
    await expect(sync()).rejects.toThrow(/may not do this yet/);
    removeZoom(ctx);
    expect(zoomStatus(ctx).connected).toBe(false);
    expect(getBookingPage(ctx, page.id).video).toBeNull();
  });

  it('marks who came to an event from Zoom’s report', async () => {
    const z = zoomFake(world);
    const talk = createGathering(ctx, {
      name: 'Talk',
      startsAt: ten,
      onlineUrl: 'https://us02web.zoom.us/w/81234567890?tk=x',
    });
    const shop = createGathering(ctx, { name: 'Shop', startsAt: ten, place: 'Here' });
    for (const n of ['kim', 'joe']) {
      const c = createContact(ctx, { firstName: n, email: `${n}@x.example` });
      signUpGuest(ctx, talk.id, c.id);
    }
    await expect(takeZoomAttendance(ctx, talk.id, world)).rejects.toThrow(/Connect Zoom/);
    await saveZoom(ctx, ZOOM, world);
    await expect(takeZoomAttendance(ctx, shop.id, world)).rejects.toThrow(/no link to a Zoom/);
    await expect(takeZoomAttendance(ctx, talk.id, world)).rejects.toThrow(/not started/);
    ctx.advance(6 * 86_400_000);
    z.people = [
      { name: 'Kim', user_email: 'KIM@x.example' },
      { name: 'Kim', user_email: 'kim@x.example' },
      { name: 'iPhone' },
    ];
    expect(await takeZoomAttendance(ctx, talk.id, world)).toEqual({ came: 1, unknown: ['iPhone'] });
    expect(
      listGuests(ctx, talk.id)
        .map((g) => g.status)
        .sort(),
    ).toEqual(['came', 'coming']);
    expect(world.calls.at(-1)?.url).toContain('/report/webinars/81234567890/participants');
    z.noReport = 404;
    await expect(takeZoomAttendance(ctx, talk.id, world)).rejects.toThrow(/no report/);
    z.noReport = 400;
    await expect(takeZoomAttendance(ctx, talk.id, world)).rejects.toThrow(/paid plan/);
  });
});

import { describe, expect, it } from 'vitest';
import { busyTimes, invitation, wallTime, zonedTime } from '../src/service/calendar.js';

const cal = (...events: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR'].join('\r\n');
const ev = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const d = (s: string) => new Date(s);
const ranges = (blocks: { start: Date; end: Date }[]) =>
  blocks.map((b) => `${b.start.toISOString()}/${b.end.toISOString()}`);

describe('time zones', () => {
  it('turns wall clock times into moments and back, across daylight saving', () => {
    expect(zonedTime({ y: 2026, m: 1, d: 15, h: 9, mi: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-01-15T14:00:00.000Z',
    );
    expect(zonedTime({ y: 2026, m: 7, d: 15, h: 9, mi: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-07-15T13:00:00.000Z',
    );
    expect(zonedTime({ y: 2026, m: 7, d: 15, h: 9, mi: 30 }, 'Asia/Kolkata').toISOString()).toBe(
      '2026-07-15T04:00:00.000Z',
    );
    expect(wallTime(d('2026-07-15T13:00:00Z'), 'America/New_York')).toEqual({
      y: 2026,
      m: 7,
      d: 15,
      h: 9,
      mi: 0,
    });
    // An unknown zone is treated as UTC rather than failing.
    expect(zonedTime({ y: 2026, m: 1, d: 1, h: 0, mi: 0 }, 'Not/AZone').toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });
});

describe('busy times from a calendar', () => {
  const from = d('2026-01-01T00:00:00Z');
  const to = d('2026-12-31T00:00:00Z');

  it('reads UTC, zoned, all-day and duration events, and skips free and cancelled ones', () => {
    const ics = cal(
      ev('UID:a', 'DTSTART:20260310T150000Z', 'DTEND:20260310T160000Z', 'SUMMARY:UTC'),
      ev('UID:b', 'DTSTART;TZID="Europe/London":20260701T090000', 'DURATION:PT1H30M'),
      ev('UID:c', 'DTSTART;VALUE=DATE:20260401'),
      ev('UID:d', 'DTSTART:20260402T100000Z', 'DTEND:20260402T110000Z', 'TRANSP:TRANSPARENT'),
      ev('UID:e', 'DTSTART:20260403T100000Z', 'DTEND:20260403T110000Z', 'STATUS:CANCELLED'),
      ev('UID:f', 'DTSTART:20260404T100000Z'),
      ev('UID:g', 'DTSTART:2026-04-05', 'DTEND:20260405T110000Z'),
      ev('UID:h', 'DTSTART:20260406T100000Z', 'DURATION:-PT1H'),
      ev('UID:i', 'DTSTART:20270101T100000Z', 'DTEND:20270101T110000Z'),
    );
    expect(ranges(busyTimes(ics, from, to, 'America/New_York'))).toEqual([
      '2026-03-10T15:00:00.000Z/2026-03-10T16:00:00.000Z',
      // An all-day event is the whole day where the business is.
      '2026-04-01T04:00:00.000Z/2026-04-02T04:00:00.000Z',
      '2026-07-01T08:00:00.000Z/2026-07-01T09:30:00.000Z',
    ]);
  });

  it('joins folded lines and ignores lines that are not properties', () => {
    const ics = cal(
      ev(
        'UID:a',
        'SUMMARY:A very long',
        '  title',
        'not a property',
        'DTSTART:2026031',
        ' 0T150000Z',
        'DURATION:PT1H',
      ),
    );
    expect(ranges(busyTimes(ics, from, to))).toEqual([
      '2026-03-10T15:00:00.000Z/2026-03-10T16:00:00.000Z',
    ]);
  });

  it('repeats weekly on chosen days, keeping the local time across a clock change', () => {
    const ics = cal(
      ev(
        'UID:w',
        'DTSTART;TZID=America/New_York:20260302T090000',
        'DTEND;TZID=America/New_York:20260302T100000',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4',
      ),
    );
    // Clocks in New York go forward on 8 March 2026.
    expect(ranges(busyTimes(ics, from, to))).toEqual([
      '2026-03-02T14:00:00.000Z/2026-03-02T15:00:00.000Z',
      '2026-03-04T14:00:00.000Z/2026-03-04T15:00:00.000Z',
      '2026-03-09T13:00:00.000Z/2026-03-09T14:00:00.000Z',
      '2026-03-11T13:00:00.000Z/2026-03-11T14:00:00.000Z',
    ]);
  });

  it('starts a weekly repeat on its first day, not earlier in that week', () => {
    const ics = cal(
      ev(
        'UID:w',
        'DTSTART:20260304T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,XX;COUNT=2',
      ),
    );
    expect(ranges(busyTimes(ics, from, to)).map((r) => r.slice(0, 10))).toEqual([
      '2026-03-04',
      '2026-03-09',
    ]);
  });

  it('stops repeats at UNTIL and leaves out excluded and moved ones', () => {
    const ics = cal(
      ev(
        'UID:daily',
        'DTSTART:20260601T080000Z',
        'DTEND:20260601T083000Z',
        'RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20260609T235959Z',
        'EXDATE:20260603T080000Z,20260605T080000Z',
      ),
      ev(
        'UID:daily',
        'RECURRENCE-ID:20260607T080000Z',
        'DTSTART:20260607T120000Z',
        'DTEND:20260607T123000Z',
      ),
    );
    expect(ranges(busyTimes(ics, from, to))).toEqual([
      '2026-06-01T08:00:00.000Z/2026-06-01T08:30:00.000Z',
      '2026-06-07T12:00:00.000Z/2026-06-07T12:30:00.000Z',
      '2026-06-09T08:00:00.000Z/2026-06-09T08:30:00.000Z',
    ]);
  });

  it('treats a date-only UNTIL as the end of that day', () => {
    const ics = cal(
      ev('UID:d', 'DTSTART:20260601T220000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;UNTIL=20260602'),
    );
    expect(busyTimes(ics, from, to)).toHaveLength(2);
  });

  it('repeats monthly (skipping short months) and yearly', () => {
    const ics = cal(
      ev('UID:m', 'DTSTART:20260131T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;COUNT=4'),
      ev('UID:y', 'DTSTART:20200215T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY'),
    );
    expect(ranges(busyTimes(ics, from, to)).map((r) => r.slice(0, 10))).toEqual([
      '2026-01-31',
      '2026-02-15',
      '2026-03-31',
      '2026-05-31',
      '2026-07-31',
    ]);
  });

  it('finds repeats of an event that began long ago, without walking every day', () => {
    const ics = cal(
      ev('UID:old', 'DTSTART:19900101T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY'),
      ev('UID:oldw', 'DTSTART:19900102T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY;INTERVAL=2'),
    );
    const blocks = busyTimes(ics, d('2026-12-07T00:00:00Z'), d('2026-12-09T00:00:00Z'));
    expect(ranges(blocks).map((r) => r.slice(0, 13))).toContain('2026-12-07T09');
    expect(ranges(blocks).map((r) => r.slice(0, 13))).toContain('2026-12-08T09');
  });

  it('shows an event that started before the window but is still going on', () => {
    const ics = cal(ev('UID:a', 'DTSTART:20251231T230000Z', 'DTEND:20260101T010000Z'));
    expect(busyTimes(ics, from, to)).toHaveLength(1);
  });

  it('treats an unknown repeat rule as a single event', () => {
    const ics = cal(
      ev('UID:a', 'DTSTART:20260310T150000Z', 'DURATION:PT1H', 'RRULE:FREQ=HOURLY;COUNT=5'),
    );
    expect(busyTimes(ics, from, to)).toHaveLength(1);
  });
});

describe('invitations', () => {
  it('writes an invitation with escaped text and folded lines', () => {
    const text = invitation({
      method: 'REQUEST',
      uid: 'b1@sam',
      sequence: 0,
      start: d('2026-12-10T15:00:00Z'),
      end: d('2026-12-10T15:30:00Z'),
      summary: 'Intro call; with Ana, Bo',
      description: `Line one\nLine two ${'x'.repeat(100)} é`,
      location: 'https://meet.example.com/abc',
      organizer: { name: 'Acme: Sales', email: 'sales@acme.test' },
      attendee: { name: 'Ana', email: 'ana@example.com' },
      stamp: d('2026-12-03T10:00:00Z'),
    });
    expect(text).toContain('METHOD:REQUEST\r\n');
    expect(text).toContain('DTSTART:20261210T150000Z\r\n');
    expect(text).toContain('SUMMARY:Intro call\\; with Ana\\, Bo\r\n');
    expect(text).toContain('ORGANIZER;CN=Acme Sales:mailto:sales@acme.test');
    expect(text).toContain('STATUS:CONFIRMED');
    for (const line of text.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    // Reading it back gives the same time.
    expect(ranges(busyTimes(text, d('2026-12-01'), d('2026-12-31')))).toEqual([
      '2026-12-10T15:00:00.000Z/2026-12-10T15:30:00.000Z',
    ]);
  });

  it('writes a cancellation', () => {
    const text = invitation({
      method: 'CANCEL',
      uid: 'b1@sam',
      sequence: 1,
      start: d('2026-12-10T15:00:00Z'),
      end: d('2026-12-10T15:30:00Z'),
      summary: 'Intro call',
      organizer: { name: 'Acme', email: 'sales@acme.test' },
      attendee: { name: 'Ana', email: 'ana@example.com' },
      stamp: d('2026-12-03T10:00:00Z'),
    });
    expect(text).toContain('STATUS:CANCELLED');
    expect(text).toContain('SEQUENCE:1');
    expect(busyTimes(text, d('2026-12-01'), d('2026-12-31'))).toEqual([]);
  });
});

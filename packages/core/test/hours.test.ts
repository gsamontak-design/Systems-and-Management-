import { describe, expect, it } from 'vitest';
import {
  addWorkingMinutes,
  workingMinutesBetween,
  type BusinessHours,
} from '../src/service/hours.js';

const weekdays: BusinessHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
const d = (s: string) => new Date(s);
const iso = (x: Date) => x.toISOString();

describe('working time', () => {
  it('counts every minute when there are no business hours', () => {
    expect(iso(addWorkingMinutes(d('2026-12-04T16:00:00Z'), 120, undefined))).toBe(
      '2026-12-04T18:00:00.000Z',
    );
    expect(
      workingMinutesBetween(d('2026-12-04T16:00:00Z'), d('2026-12-04T18:30:00Z'), undefined),
    ).toBe(150);
  });

  it('skips nights and weekends', () => {
    // Friday 16:00 in London plus two working hours is Monday 10:00.
    const fri = d('2026-12-04T16:00:00Z');
    expect(iso(addWorkingMinutes(fri, 120, weekdays, 'Europe/London'))).toBe(
      '2026-12-07T10:00:00.000Z',
    );
    expect(workingMinutesBetween(fri, d('2026-12-07T10:00:00Z'), weekdays, 'Europe/London')).toBe(
      120,
    );
    // From a Saturday, the clock starts on Monday morning.
    expect(iso(addWorkingMinutes(d('2026-12-05T12:00:00Z'), 30, weekdays, 'Europe/London'))).toBe(
      '2026-12-07T09:30:00.000Z',
    );
    // Before opening on a weekday.
    expect(iso(addWorkingMinutes(d('2026-12-07T06:10:00Z'), 60, weekdays, 'Europe/London'))).toBe(
      '2026-12-07T10:00:00.000Z',
    );
    expect(workingMinutesBetween(fri, fri, weekdays)).toBe(0);
  });

  it('handles half-hour openings, late closings and daylight saving', () => {
    const odd: BusinessHours = { days: [1, 2, 3, 4, 5], start: '09:30', end: '24:00' };
    expect(iso(addWorkingMinutes(d('2026-12-07T09:00:00Z'), 45, odd, 'UTC'))).toBe(
      '2026-12-07T10:15:00.000Z',
    );
    expect(iso(addWorkingMinutes(d('2026-12-07T23:30:00Z'), 60, odd, 'UTC'))).toBe(
      '2026-12-08T10:00:00.000Z',
    );
    // New York moves its clocks forward on Sunday 14 March 2027.
    const nyFri = d('2027-03-12T21:00:00Z'); // 16:00 EST
    expect(iso(addWorkingMinutes(nyFri, 120, weekdays, 'America/New_York'))).toBe(
      '2027-03-15T14:00:00.000Z', // 10:00 EDT
    );
    // An unknown time zone is treated as UTC.
    expect(iso(addWorkingMinutes(d('2026-12-04T16:00:00Z'), 120, weekdays, 'Not/AZone'))).toBe(
      '2026-12-07T10:00:00.000Z',
    );
  });
});

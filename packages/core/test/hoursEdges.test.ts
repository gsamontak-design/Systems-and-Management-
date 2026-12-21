import { describe, expect, it } from 'vitest';
import {
  addWorkingMinutes,
  closedDates,
  workingMinutesBetween,
  type BusinessHours,
} from '../src/service/hours.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const weekdays: BusinessHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
const d = (s: string) => new Date(s);

describe('working time at the edges', () => {
  it('uses UTC and no closed days unless told otherwise', () => {
    // Monday 16:30 plus an hour is Tuesday 09:30.
    const from = d('2026-12-07T16:30:00Z');
    expect(addWorkingMinutes(from, 60, weekdays).toISOString()).toBe('2026-12-08T09:30:00.000Z');
    expect(workingMinutesBetween(from, d('2026-12-08T09:30:00Z'), weekdays)).toBe(60);
    // A time zone nobody knows counts as UTC, in both directions.
    expect(workingMinutesBetween(from, d('2026-12-07T16:45:00Z'), weekdays, 'Mars/Base')).toBe(15);
  });

  it('counts nothing when the end comes before opening time', () => {
    expect(
      workingMinutesBetween(d('2026-12-07T06:00:00Z'), d('2026-12-07T08:30:00Z'), weekdays),
    ).toBe(0);
    expect(
      workingMinutesBetween(d('2026-12-07T08:30:00Z'), d('2026-12-07T06:00:00Z'), weekdays),
    ).toBe(0);
  });

  it('gives up after a year when the business is never open', () => {
    const sundays: BusinessHours = { ...weekdays, days: [0] };
    const closed = new Set<string>();
    for (let t = Date.parse('2026-12-06'); t < Date.parse('2029-12-31'); t += 7 * 86_400_000) {
      closed.add(new Date(t).toISOString().slice(0, 10));
    }
    const from = d('2026-12-07T10:00:00Z');
    expect(addWorkingMinutes(from, 60, sundays, 'UTC', closed)).toEqual(from);
  });

  it('has no closed days before settings are saved, or when none are set', () => {
    expect(closedDates(null).size).toBe(0);
    const ctx = makeCtx();
    const settings = saveSettings(ctx, {
      businessName: 'B',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Market St',
    });
    expect(closedDates(settings).size).toBe(0);
    expect(() =>
      saveSettings(ctx, { businessHours: { days: [1], start: '17:00', end: '09:00' } }),
    ).toThrow(/must end after they start/);
  });
});

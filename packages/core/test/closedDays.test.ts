import { describe, expect, it } from 'vitest';
import { availableSlots, bookSlot, createBookingPage } from '../src/service/booking.js';
import { addWorkingMinutes, workingMinutesBetween } from '../src/service/hours.js';
import { createTicket } from '../src/service/tickets.js';
import { getSettings, saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const weekdays = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
const base = {
  businessName: 'B',
  fromName: 'B',
  fromEmail: 'b@b.example',
  postalAddress: '1 Market St',
};
const friday = { date: '2026-12-04', name: 'Staff day' };

describe('closed days', () => {
  it('do not count as working time, in the business’s time zone', () => {
    const closed = new Set(['2026-12-25', '2026-12-28']);
    const from = new Date('2026-12-24T16:00:00Z'); // Thursday
    const due = addWorkingMinutes(from, 120, weekdays, 'UTC', closed);
    expect(due.toISOString()).toBe('2026-12-29T10:00:00.000Z');
    expect(workingMinutesBetween(from, due, weekdays, 'UTC', closed)).toBe(120);
    // Auckland is 13 hours ahead: 20:00 UTC on the 24th is already 09:00 on the 25th there.
    expect(
      addWorkingMinutes(
        new Date('2026-12-24T20:00:00Z'),
        60,
        weekdays,
        'Pacific/Auckland',
        closed,
      ).toISOString(),
    ).toBe('2026-12-28T21:00:00.000Z');
  });

  it('move ticket targets only when business hours are set', () => {
    const ctx = makeCtx(); // Thursday 3 December, 00:00
    saveSettings(ctx, { ...base, closedDays: [{ date: '2026-12-03', name: 'Closed' }] });
    const due = () => createTicket(ctx, { subject: 'x' }).firstResponseDueAt;
    expect(due()).toBe('2026-12-03T08:00:00.000Z');
    saveSettings(ctx, { businessHours: weekdays });
    expect(due()).toBe('2026-12-04T17:00:00.000Z');
  });

  it('are never offered or bookable, with or without business hours', () => {
    const ctx = makeCtx();
    saveSettings(ctx, base);
    const page = createBookingPage(ctx, { slug: 'call', title: 'Call', durationMinutes: 60 });
    const onFriday = () =>
      availableSlots(ctx, page.id).filter((s) => s.start.startsWith(friday.date)).length;
    expect(onFriday()).toBeGreaterThan(0);
    saveSettings(ctx, { closedDays: [friday] });
    expect(onFriday()).toBe(0);
    expect(() =>
      bookSlot(ctx, {
        page: 'call',
        start: '2026-12-04T10:00:00Z',
        name: 'Ann',
        email: 'ann@x.example',
      }),
    ).toThrow(/no longer free/);
  });

  it('are checked when saved', () => {
    const ctx = makeCtx();
    saveSettings(ctx, base);
    expect(() => saveSettings(ctx, { closedDays: [friday, friday] })).toThrow(/twice/);
    expect(() => saveSettings(ctx, { closedDays: [{ date: '2026-02-30', name: 'x' }] })).toThrow();
    const many = Array.from({ length: 101 }, (_, i) => ({
      date: String(2000 + i) + '-01-01',
      name: 'x',
    }));
    expect(() => saveSettings(ctx, { closedDays: many })).toThrow();
    expect(getSettings(ctx)?.closedDays).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import {
  availableSlots,
  bookSlot,
  createBookingPage,
  createUser,
  deleteBookingPage,
  deleteBookingResource,
  listBookingResources,
  listTasks,
  pageResources,
  rescheduleBooking,
  saveBookingResource,
  setPageResources,
  type BookingPageInput,
  type Ctx,
  type ResourceUse,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const all = { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '12:00' };
const page = (ctx: Ctx, title: string, more: Partial<BookingPageInput> = {}) =>
  createBookingPage(ctx, {
    title,
    durationMinutes: 60,
    availability: all,
    noticeMinutes: 0,
    ...more,
  });
const use = (resourceId: string, per: ResourceUse['per'] = 'time', amount = 1) => ({
  resourceId,
  amount,
  per,
});
/** The first time of tomorrow, which every page offers. */
const first = (ctx: Ctx, id: string) =>
  availableSlots(ctx, id, { from: new Date(ctx.now().getTime() + 86_400_000) })[0]?.start ?? '';
let n = 0;
const book = (ctx: Ctx, id: string, start: string, more = {}) =>
  bookSlot(ctx, { page: id, start, name: 'P', email: `p${String(++n)}@m.example`, ...more });
const at = (ctx: Ctx, id: string, start: string) =>
  availableSlots(ctx, id).find((s) => s.start === start);

describe('375: rooms and equipment', () => {
  it('lets two rooms run side by side, and never gives one room twice', () => {
    const ctx = makeCtx();
    const blue = saveBookingResource(ctx, { name: 'Blue room', quantity: 1 });
    const red = saveBookingResource(ctx, { name: 'Red room', quantity: 1 });
    const [a, b, c, plain] = ['A', 'B', 'C', 'Plain'].map((t) => page(ctx, t));
    if (a === undefined || b === undefined || c === undefined || plain === undefined) return;
    setPageResources(ctx, a.id, [use(blue.id)]);
    setPageResources(ctx, b.id, [use(red.id)]);
    setPageResources(ctx, c.id, [use(blue.id), use(red.id)]);
    const start = first(ctx, a.id);
    book(ctx, a.id, start);
    expect(at(ctx, b.id, start)).toBeDefined();
    expect(at(ctx, c.id, start)).toBeUndefined();
    // A page that names nothing needs the whole business, both ways round.
    expect(at(ctx, plain.id, start)).toBeUndefined();
    expect(() => book(ctx, c.id, start)).toThrow(/no longer free/);
    book(ctx, b.id, start);
    const later = new Date(Date.parse(start) + 3_600_000).toISOString();
    book(ctx, plain.id, later);
    expect(at(ctx, a.id, later)).toBeUndefined();
    // Booked online while this computer was off: kept, and a person is asked to sort it out.
    expect(book(ctx, c.id, start, { acceptClash: true }).clash).toBe(true);
    expect(listTasks(ctx).items.some((t) => t.title.includes('clash'))).toBe(true);
  });

  it('counts equipment for each person, and a room once for a class', () => {
    const ctx = makeCtx();
    const hall = saveBookingResource(ctx, { name: 'Hall', quantity: 1 });
    const bikes = saveBookingResource(ctx, { name: 'Bike', quantity: 5 });
    const ride = page(ctx, 'Ride', { capacity: 10 });
    const tour = page(ctx, 'Tour', { capacity: 10 });
    setPageResources(ctx, ride.id, [use(hall.id), use(bikes.id, 'person')]);
    setPageResources(ctx, tour.id, [use(bikes.id, 'person', 2)]);
    const start = first(ctx, ride.id);
    expect(at(ctx, ride.id, start)?.left).toBe(5);
    expect(at(ctx, tour.id, start)?.left).toBe(2);
    book(ctx, ride.id, start);
    book(ctx, ride.id, start);
    expect(at(ctx, ride.id, start)?.left).toBe(3);
    expect(at(ctx, tour.id, start)?.left).toBe(1);
    const t = book(ctx, tour.id, start);
    expect(at(ctx, tour.id, start)).toBeUndefined();
    expect(at(ctx, ride.id, start)?.left).toBe(1);
    // Moving it away gives its bikes back.
    rescheduleBooking(ctx, t.id, new Date(Date.parse(start) + 3_600_000).toISOString());
    expect(at(ctx, ride.id, start)?.left).toBe(3);
    saveBookingResource(ctx, { name: 'Bike', quantity: 0 }, bikes.id);
    expect(availableSlots(ctx, ride.id)).toEqual([]);
  });

  it('counts what is in use at one moment, not all that touches the time', () => {
    const ctx = makeCtx();
    const chair = saveBookingResource(ctx, { name: 'Chair', quantity: 2 });
    const long = page(ctx, 'Long', { durationMinutes: 120 });
    const short = page(ctx, 'Short');
    setPageResources(ctx, long.id, [use(chair.id)]);
    setPageResources(ctx, short.id, [use(chair.id)]);
    const start = first(ctx, short.id);
    // Two short ones after each other share one chair, so the other is free throughout.
    book(ctx, short.id, start);
    book(ctx, short.id, new Date(Date.parse(start) + 3_600_000).toISOString());
    expect(at(ctx, long.id, start)).toBeDefined();
  });

  it('never needs one person twice, whatever the rooms', () => {
    const ctx = makeCtx();
    const user = (name: string) =>
      createUser(ctx, {
        name,
        email: `${name}@bloom.example`,
        password: 'a-long-password-1',
        role: 'owner',
      }).id;
    const ann = user('ann');
    const r1 = saveBookingResource(ctx, { name: 'One', quantity: 1 });
    const r2 = saveBookingResource(ctx, { name: 'Two', quantity: 1 });
    const a = page(ctx, 'A', { hostIds: [ann] });
    const b = page(ctx, 'B', { hostIds: [ann] });
    setPageResources(ctx, a.id, [use(r1.id)]);
    setPageResources(ctx, b.id, [use(r2.id)]);
    const start = first(ctx, a.id);
    book(ctx, a.id, start);
    expect(at(ctx, b.id, start)).toBeUndefined();
  });

  it('keeps the list in order', () => {
    const ctx = makeCtx();
    const room = saveBookingResource(ctx, { name: 'Room', quantity: 1 });
    expect(() => saveBookingResource(ctx, { name: 'room', quantity: 1 })).toThrow(/already/);
    expect(() => saveBookingResource(ctx, { name: 'X', quantity: 1 }, 'none')).toThrow(
      /not found/i,
    );
    const p = page(ctx, 'Massage');
    expect(() => setPageResources(ctx, 'none', [])).toThrow(/not found/i);
    expect(() => setPageResources(ctx, p.id, [use('none')])).toThrow(/not found/i);
    expect(() => setPageResources(ctx, p.id, [use(room.id), use(room.id)])).toThrow(/twice/);
    setPageResources(ctx, p.id, [use(room.id)]);
    expect(listBookingResources(ctx)).toMatchObject([{ name: 'Room', pages: ['Massage'] }]);
    expect(() => {
      deleteBookingResource(ctx, room.id);
    }).toThrow(/used by Massage/);
    deleteBookingPage(ctx, p.id);
    expect(pageResources(ctx).size).toBe(0);
    deleteBookingResource(ctx, room.id);
    expect(listBookingResources(ctx)).toEqual([]);
  });
});

import { expect, it } from 'vitest';
import { visitOrder } from '../src/util/visitOrder.js';

/** Places on a line: the distance is just the difference. */
const km = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  Math.abs(a.lat - b.lat) + Math.abs(a.lng - b.lng);
const stop = (id: string, lat: number | null, at: string | null = null) => ({
  id,
  lat,
  lng: lat === null ? null : 0,
  at,
});

it('puts visits in a short order, whichever end it starts at', () => {
  const order = visitOrder([stop('c', 30), stop('a', 0), stop('d', 40), stop('b', 10)], km);
  expect(['a,b,c,d', 'd,c,b,a']).toContain(order.join());
});

it('keeps agreed times in their order and fits the rest around them', () => {
  const stops = [
    stop('late', 0, '15:00'),
    stop('near early', 41),
    stop('early', 40, '09:00'),
    stop('near late', 1),
  ];
  const order = visitOrder(stops, km);
  expect(order.indexOf('early')).toBeLessThan(order.indexOf('late'));
  expect(order).toHaveLength(4);
  // The route is as short as it can be: 41, 40, 1, 0.
  expect(order.join()).toBe('near early,early,near late,late');
});

it('puts visits without a place last, but one with a time where its time is', () => {
  expect(
    visitOrder(
      [stop('nowhere', null), stop('a', 0), stop('call', null, '08:00'), stop('b', 5, '10:00')],
      km,
    ),
  ).toEqual(['call', 'b', 'a', 'nowhere']);
  expect(visitOrder([], km)).toEqual([]);
  expect(visitOrder([stop('x', null), stop('y', null)], km)).toEqual(['x', 'y']);
});

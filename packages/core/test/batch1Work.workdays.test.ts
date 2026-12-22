import { expect, it } from 'vitest';
import { workdaysBetween } from '../src/util/workdays.js';

it('counts working days after the first day, up to and including the last', () => {
  expect(workdaysBetween('2026-12-07', '2026-12-08')).toBe(1); // Mon to Tue
  expect(workdaysBetween('2026-12-04', '2026-12-07')).toBe(1); // Fri to Mon
  expect(workdaysBetween('2026-12-04', '2026-12-06')).toBe(0); // Fri to Sun
  expect(workdaysBetween('2026-12-05', '2026-12-07')).toBe(1); // Sat to Mon
  expect(workdaysBetween('2026-12-07', '2026-12-14')).toBe(5);
  expect(workdaysBetween('2026-12-07', '2026-12-07')).toBe(0);
  expect(workdaysBetween('2026-01-01', '2027-01-01')).toBe(261);
});

it('is the same number below zero when the dates are the other way round', () => {
  expect(workdaysBetween('2026-12-14', '2026-12-07')).toBe(-5);
  expect(workdaysBetween('2026-12-07', '2026-12-04')).toBe(-1);
  expect(Object.is(workdaysBetween('2026-12-06', '2026-12-04'), 0)).toBe(true);
});

it('is quick for dates centuries apart', () => {
  expect(workdaysBetween('0001-01-01', '9999-12-31')).toBeGreaterThan(2_000_000);
});

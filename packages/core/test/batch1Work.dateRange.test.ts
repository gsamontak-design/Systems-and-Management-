import { expect, it } from 'vitest';
import { dateRange } from '../src/util/dateRange.js';

const at = (name: Parameters<typeof dateRange>[0], today = '2026-12-03') => {
  const r = dateRange(name, today);
  return `${r.from} ${r.to}`;
};

it('gives the first and last day of named weeks (Monday to Sunday)', () => {
  expect(at('this_week')).toBe('2026-11-30 2026-12-06');
  expect(at('last_week')).toBe('2026-11-23 2026-11-29');
  expect(at('next_week')).toBe('2026-12-07 2026-12-13');
  expect(at('this_week', '2026-12-06')).toBe('2026-11-30 2026-12-06'); // a Sunday
  expect(at('this_week', '2026-12-07')).toBe('2026-12-07 2026-12-13'); // a Monday
});

it('gives months, quarters and years, across the turn of the year', () => {
  expect(at('this_month')).toBe('2026-12-01 2026-12-31');
  expect(at('last_month')).toBe('2026-11-01 2026-11-30');
  expect(at('next_month')).toBe('2027-01-01 2027-01-31');
  expect(at('next_month', '2028-01-31')).toBe('2028-02-01 2028-02-29');
  expect(at('this_quarter')).toBe('2026-10-01 2026-12-31');
  expect(at('last_quarter')).toBe('2026-07-01 2026-09-30');
  expect(at('next_quarter')).toBe('2027-01-01 2027-03-31');
  expect(at('last_quarter', '2026-02-10')).toBe('2025-10-01 2025-12-31');
  expect(at('this_year')).toBe('2026-01-01 2026-12-31');
  expect(at('last_year')).toBe('2025-01-01 2025-12-31');
  expect(at('next_year')).toBe('2027-01-01 2027-12-31');
});

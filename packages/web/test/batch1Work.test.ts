import { afterEach, expect, it } from 'vitest';
import { boxTime, day, setZone, typedTime } from '../src/api.js';

afterEach(() => {
  setZone(undefined);
});

it('turns typed times into moments in the person’s own time zone, and back', () => {
  setZone('America/New_York');
  expect(typedTime('2026-07-01T09:00')).toBe('2026-07-01T13:00:00.000Z');
  expect(typedTime('2026-12-01T09:00')).toBe('2026-12-01T14:00:00.000Z');
  // The day the clocks go forward, just before and after they do.
  expect(typedTime('2026-03-08T01:30')).toBe('2026-03-08T06:30:00.000Z');
  expect(typedTime('2026-03-08T03:30')).toBe('2026-03-08T07:30:00.000Z');
  expect(boxTime('2026-12-01T03:00:00.000Z')).toBe('2026-11-30T22:00');
  expect(boxTime(null)).toBe('');
  expect(day('2026-12-01T03:00:00.000Z')).toContain('30');
  expect(day('2026-12-01')).toMatch(/\b0?1\b/); // a plain date is that day everywhere
});

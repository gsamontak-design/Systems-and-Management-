import { expect, it } from 'vitest';
import { dayAfter, formatWait, hoursText, mondayOf } from '../src/screens/waitWords.js';

it('says how long someone waits, and counts days across a month and a week', () => {
  expect([1, 89, 90, 47 * 60, 48 * 60].map(formatWait)).toEqual([
    '1 minute',
    '89 minutes',
    '2 hours',
    '47 hours',
    '2 days',
  ]);
  expect(hoursText(425)).toBe('7h 05m');
  expect(dayAfter('2026-12-31', 1)).toBe('2027-01-01');
  expect(['2026-12-27', '2026-12-28'].map(mondayOf)).toEqual(['2026-12-21', '2026-12-28']);
});

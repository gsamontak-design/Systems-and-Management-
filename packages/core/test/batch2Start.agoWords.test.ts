import { expect, it } from 'vitest';
import { agoWords } from '../src/util/agoWords.js';

it('says how long ago in plain words', () => {
  expect([0, 1, 2, 13, 14, 20, 21, 59, 60, 89, 90, 364, 365, 729, 730].map(agoWords)).toEqual([
    'today',
    'yesterday',
    '2 days ago',
    '13 days ago',
    '2 weeks ago',
    '2 weeks ago',
    '3 weeks ago',
    '8 weeks ago',
    '2 months ago',
    '2 months ago',
    '3 months ago',
    '12 months ago',
    'over a year ago',
    'over a year ago',
    'over 2 years ago',
  ]);
  expect(agoWords(-3)).toBe('today');
});

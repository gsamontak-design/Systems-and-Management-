import { describe, expect, it } from 'vitest';
import { spokenClock } from '../src/util/spokenClock.js';

describe('the time of day in spoken words', () => {
  it.each([
    ['call me at 3 pm please', { h: 15, mi: 0 }],
    ['after 10:30 is fine', { h: 10, mi: 30 }],
    ['at 9 a.m. on Friday', { h: 9, mi: 0 }],
    ['2:15pm', { h: 14, mi: 15 }],
    ['at 14:45', { h: 14, mi: 45 }],
    ['12 pm', { h: 12, mi: 0 }],
    ['12 am', { h: 0, mi: 0 }],
    ['about half past 2, at 4 PM', { h: 16, mi: 0 }],
    ['I need 3 boxes', null],
    ['ring 07700 900456', null],
    ['at 25:10', null],
    ['at 13 pm', null],
    ['', null],
  ])('%s', (text, time) => {
    expect(spokenClock(text)).toEqual(time);
  });
});

import { expect, it } from 'vitest';
import { suggestDomain } from '../src/util/suggestDomain.js';

it.each([
  ['gmial.com', 'gmail.com'],
  ['gmail.con', 'gmail.com'],
  ['gmail.co', 'gmail.com'],
  ['ggmail.com', 'gmail.com'],
  ['gmail.com', null],
  ['bloom.com', null],
  ['gmxx.net', 'gmx.net'],
  ['gmaill.con', null],
  ['', null],
])('reads %s as %s', (typed, meant) => {
  expect(suggestDomain(typed, ['gmail.com', 'gmx.com', 'gmx.net'])).toBe(meant);
});

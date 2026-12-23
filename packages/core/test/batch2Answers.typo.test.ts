import { expect, it } from 'vitest';
import { withinTypos } from '../src/util/typos.js';

it('tells a slip of the finger from another word', () => {
  expect(withinTypos('refund', 'refund', 0)).toBe(true);
  expect(withinTypos('refnud', 'refund', 1)).toBe(true); // two letters swapped is one slip
  expect(withinTypos('refnd', 'refund', 1)).toBe(true);
  expect(withinTypos('refuund', 'refund', 1)).toBe(true);
  expect(withinTypos('rafund', 'refund', 1)).toBe(true);
  expect(withinTypos('rafnd', 'refund', 1)).toBe(false);
  expect(withinTypos('rafnd', 'refund', 2)).toBe(true);
  expect(withinTypos('refund', 'return', 1)).toBe(false);
  expect(withinTypos('', 'ab', 2)).toBe(true);
  expect(withinTypos('', 'abc', 2)).toBe(false);
  expect(withinTypos('café', 'cafe', 1)).toBe(true);
  expect(withinTypos('a'.repeat(50), 'b', 2)).toBe(false);
});

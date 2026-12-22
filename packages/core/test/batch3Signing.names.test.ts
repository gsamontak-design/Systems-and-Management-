import { expect, it } from 'vitest';
import { matchName } from '../src/util/matchName.js';

const NAMES = ['Garden design', 'Garden lights', 'Café table', 'Lawn mowing (monthly)'];

it('finds the same name, whatever the capitals, accents, marks and plural', () => {
  expect(matchName('garden DESIGN', NAMES)).toBe(0);
  expect(matchName('Cafe  table!', NAMES)).toBe(2);
  expect(matchName('cafe tables', NAMES)).toBe(2);
  expect(matchName('lawn mowing monthly', NAMES)).toBe(3);
});

it('finds the only name that has all of the words', () => {
  expect(matchName('lights', NAMES)).toBe(1);
  expect(matchName('mowing lawn', NAMES)).toBe(3);
});

it('never guesses', () => {
  expect(matchName('garden', NAMES)).toBe(-1);
  expect(matchName('Garden design and planting', NAMES)).toBe(-1);
  expect(matchName('fence', NAMES)).toBe(-1);
  expect(matchName('', NAMES)).toBe(-1);
  expect(matchName('!!', NAMES)).toBe(-1);
  // Twice the same name: nobody can say which.
  expect(matchName('Sign', ['Sign', 'sign'])).toBe(-1);
  expect(matchName('Sign', ['Sign', 'sign', 'Sign board'])).toBe(-1);
});

it('prefers the exact name to a longer one, and reads other scripts', () => {
  expect(matchName('Design', ['Design plus', 'Design'])).toBe(1);
  expect(matchName('বাগান', ['বাগান', 'টেবিল'])).toBe(0);
});

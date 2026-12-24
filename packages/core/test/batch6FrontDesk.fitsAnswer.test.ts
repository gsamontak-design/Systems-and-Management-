import { expect, it } from 'vitest';
import { fitsAnswer } from '../src/util/fitsAnswer.js';

it.each([
  ['yes', '', 'Yes, we do', true],
  ['yes', '', 'yeah', true],
  ['yes', '', 'No thanks', false],
  ['no', '', 'nope', true],
  ['no', '', 'Yes', false],
  ['yes', '', 'No idea', null],
  ['yes', '', 'not sure', null],
  ['yes', '', 'We live in Springfield', null],
  ['least', '1000', 'About $1,500', true],
  ['least', '1000', '1k', true],
  ['least', '1000', '2.5k maybe', true],
  ['least', '1000', '999.99', false],
  ['least', '1000', 'quite a lot', null],
  ['most', '10', '10 people', true],
  ['most', '10', '12', false],
  ['words', 'wedding, Big party', 'It is for a WEDDING in May', true],
  ['words', 'wedding, big party', 'a big party', true],
  ['words', 'art', 'It starts in May', false],
  ['words', 'Café (big)', 'our café (big) one', true],
  ['words', 'art', '', null],
  ['any', '', 'whatever', true],
  ['any', '', '  ', null],
] as const)('%s %s: "%s" -> %s', (rule, value, answer, expected) => {
  expect(fitsAnswer(rule, value, answer)).toBe(expected);
});

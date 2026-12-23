import { expect, it } from 'vitest';
import { sharesPhrase } from '../src/util/sharesPhrase.js';

it('finds a run of the same words in two texts', () => {
  const email = 'Your roses, Ann, are ready to collect on Friday!';
  expect(sharesPhrase('They say your roses ann are ready now', email, 5)).toBe(true);
  expect(sharesPhrase('YOUR ROSES -- ANN ARE READY', email, 5)).toBe(true);
  expect(sharesPhrase('Your roses are ready to collect', email, 5)).toBe(false);
  expect(sharesPhrase('are ready to collect', email, 5)).toBe(false);
  expect(sharesPhrase('are ready to collect', email, 4)).toBe(true);
  expect(sharesPhrase('art ready to collect', email, 4)).toBe(false);
  expect(sharesPhrase('ready', 'already gone', 1)).toBe(false);
  expect(sharesPhrase('', email, 3)).toBe(false);
  expect(sharesPhrase('Größe zählt für José', 'Die größe zählt für josé sehr', 4)).toBe(true);
});

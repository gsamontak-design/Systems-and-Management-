import { expect, it } from 'vitest';
import { hideWords } from '../src/util/hideWords.js';

it('takes names, email addresses and phone numbers out of a text', () => {
  expect(
    hideWords('Ann Lee (ann@x.com, +44 20 7946 0000) wrote. Ann called.', ['Ann Lee', 'Ann']),
  ).toBe('[…] ([…], […]) wrote. […] called.');
  expect(hideWords('ANN LEE and annual', ['Ann Lee', 'Ann'])).toBe('[…] and annual');
});

it('leaves short numbers, dates and ordinary words alone', () => {
  const text = 'Press 3 times, wait 10 minutes, version 12.4.1, since 2026-12-03.';
  expect(hideWords(text, ['', ' ', 'a'])).toBe(text);
});

it('copes with signs that mean something in a pattern, and accents', () => {
  expect(hideWords('Pay C++ (UK) Ltd. now', ['C++ (UK) Ltd.'])).toBe('Pay […] now');
  expect(hideWords('Zoë and Zoëlle', ['Zoë'])).toBe('[…] and Zoëlle');
});

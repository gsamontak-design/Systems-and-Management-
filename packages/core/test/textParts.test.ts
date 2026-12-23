import { expect, it } from 'vitest';
import { textParts } from '../src/util/textParts.js';

it('counts how many parts a text is sent as', () => {
  expect(textParts('')).toEqual({ length: 0, parts: 0, unicode: false });
  expect(textParts('Hello')).toEqual({ length: 5, parts: 1, unicode: false });
  expect(textParts('€5')).toEqual({ length: 3, parts: 1, unicode: false });
  expect(textParts('a'.repeat(160)).parts).toBe(1);
  expect(textParts('a'.repeat(161)).parts).toBe(2);
  expect(textParts('a'.repeat(307)).parts).toBe(3);
  expect(textParts('Hi 🌷')).toEqual({ length: 5, parts: 1, unicode: true });
  expect(textParts('ж'.repeat(70)).parts).toBe(1);
  expect(textParts('ж'.repeat(71)).parts).toBe(2);
  expect(textParts('Line one\nLine {two}').unicode).toBe(false);
});

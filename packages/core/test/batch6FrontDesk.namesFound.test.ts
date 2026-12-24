import { expect, it } from 'vitest';
import { namesFound } from '../src/util/namesFound.js';

it('finds whole names, in the order they first come', () => {
  const text = 'Try **Petal & Co.** first; Bloom Florist is good too. Petal & Co also delivers.';
  expect(namesFound(text, ['Bloom Florist', 'Petal and Co', 'Rose Hall'])).toEqual([
    'Petal and Co',
    'Bloom Florist',
  ]);
});
it('does not find a name inside another word, and ignores case and accents', () => {
  expect(namesFound('Blooming marvellous', ['Bloom'])).toEqual([]);
  expect(namesFound('CAFÉ ROMA, on the corner', ['Cafe Roma'])).toEqual(['Cafe Roma']);
  expect(namesFound('see bloom.example/shop', ['bloom.example'])).toEqual(['bloom.example']);
});
it('ignores empty names and finds nothing in nothing', () => {
  expect(namesFound('', ['Bloom'])).toEqual([]);
  expect(namesFound('a b', ['', ' - '])).toEqual([]);
});

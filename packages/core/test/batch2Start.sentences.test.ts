import { expect, it } from 'vitest';
import { sentences } from '../src/util/sentences.js';

it('cuts text into sentences and lines, and keeps prices and web addresses whole', () => {
  expect(sentences('Hi Ann,\n\nRoses are £2.50 each. Order today! Can you wait? Yes')).toEqual([
    'Hi Ann,',
    'Roses are £2.50 each.',
    'Order today!',
    'Can you wait?',
    'Yes',
  ]);
  expect(sentences('See www.bloom.example/shop. Thanks')).toEqual([
    'See www.bloom.example/shop.',
    'Thanks',
  ]);
  expect(sentences('Wow... really?!  \r\n  Fine.')).toEqual(['Wow...', 'really?!', 'Fine.']);
  expect(sentences('  \n ')).toEqual([]);
});

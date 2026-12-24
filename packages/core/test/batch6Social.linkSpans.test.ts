import { expect, it } from 'vitest';
import { linkSpans } from '../src/util/linkSpans.js';

it('finds web addresses with their place counted in bytes', () => {
  expect(linkSpans('See https://a.example/x now')).toEqual([
    { url: 'https://a.example/x', start: 4, end: 23 },
  ]);
  expect(linkSpans('Café 🌷 http://a.example')).toEqual([
    { url: 'http://a.example', start: 11, end: 27 },
  ]);
  expect(linkSpans('https://a.example\nhttps://b.example')).toEqual([
    { url: 'https://a.example', start: 0, end: 17 },
    { url: 'https://b.example', start: 18, end: 35 },
  ]);
});

it('leaves punctuation after an address out', () => {
  expect(linkSpans('(https://a.example/x). Bye').map((l) => l.url)).toEqual([
    'https://a.example/x',
  ]);
  expect(
    linkSpans('Go to https://a.example/x?b=1, or https://b.example!').map((l) => l.url),
  ).toEqual(['https://a.example/x?b=1', 'https://b.example']);
  expect(linkSpans('no address, a.example or https:// here')).toEqual([]);
});

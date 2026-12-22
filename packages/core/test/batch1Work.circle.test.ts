import { expect, it } from 'vitest';
import { makesCircle } from '../src/util/circle.js';

it('says when a new "waits for" would lead back to itself', () => {
  const waits: [string, string][] = [
    ['b', 'a'],
    ['c', 'b'],
    ['c', 'x'],
  ];
  expect(makesCircle(waits, 'a', 'c')).toBe(true); // a waits for c, c for b, b for a
  expect(makesCircle(waits, 'a', 'b')).toBe(true);
  expect(makesCircle(waits, 'a', 'a')).toBe(true);
  expect(makesCircle(waits, 'x', 'a')).toBe(false);
  expect(makesCircle(waits, 'c', 'a')).toBe(false);
  expect(makesCircle([], 'a', 'b')).toBe(false);
});

it('stops even when the list already holds a circle or a long chain', () => {
  expect(
    makesCircle(
      [
        ['p', 'q'],
        ['q', 'p'],
      ],
      'a',
      'p',
    ),
  ).toBe(false);
  const chain = Array.from({ length: 20_000 }, (_, i): [string, string] => [
    String(i + 1),
    String(i),
  ]);
  expect(makesCircle(chain, '0', '20000')).toBe(true);
});

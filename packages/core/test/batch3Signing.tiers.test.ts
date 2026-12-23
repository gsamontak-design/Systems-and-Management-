import { expect, it } from 'vitest';
import { tieredCommission } from '../src/util/tieredCommission.js';

it('uses one rate without tiers, rounded to the nearest cent', () => {
  expect(tieredCommission(100_000, 500, [])).toBe(5000);
  expect(tieredCommission(333, 1000, [])).toBe(33);
  expect(tieredCommission(335, 1000, [])).toBe(34);
  expect(tieredCommission(0, 500, [])).toBe(0);
  expect(tieredCommission(-100, 500, [])).toBe(0);
});

it('pays each part of the amount at the rate of its own tier, in any order', () => {
  const tiers = [
    { fromCents: 200_000, rateBp: 1000 },
    { fromCents: 100_000, rateBp: 700 },
  ];
  expect(tieredCommission(100_000, 500, tiers)).toBe(5000);
  expect(tieredCommission(150_000, 500, tiers)).toBe(5000 + 3500);
  expect(tieredCommission(250_000, 500, tiers)).toBe(5000 + 7000 + 5000);
  // The list that was passed in stays as it was.
  expect(tiers[0]?.fromCents).toBe(200_000);
});

it('rounds once, at the end', () => {
  // 0.05 + 0.45 = 0.5 of a cent.
  expect(tieredCommission(10, 500, [{ fromCents: 1, rateBp: 500 }])).toBe(1);
});

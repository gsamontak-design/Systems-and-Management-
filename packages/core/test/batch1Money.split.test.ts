import { describe, expect, it } from 'vitest';
import { splitByWeights } from '../src/revenue/split.js';

describe('splitByWeights', () => {
  it('always adds up to the total', () => {
    expect(splitByWeights(100, [1, 1, 1])).toEqual([33, 34, 33]);
    expect(splitByWeights(1001, [3000, 7000])).toEqual([300, 701]);
    expect(splitByWeights(5, [0, 0])).toEqual([0, 0]);
    expect(splitByWeights(7, [0, 3, 0])).toEqual([0, 7, 0]);
    expect(splitByWeights(0, [1, 2])).toEqual([0, 0]);
    expect(splitByWeights(9, [])).toEqual([]);
    for (let total = 0; total < 400; total += 7) {
      for (const w of [
        [1, 2, 3],
        [3333, 3333, 3334],
        [1, 9999],
        [0, 5, 0, 1],
      ]) {
        const parts = splitByWeights(total, w);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
        expect(parts.every((p) => Number.isInteger(p) && p >= 0)).toBe(true);
      }
    }
  });
});

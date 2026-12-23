import { describe, expect, it } from 'vitest';
import { feePeriods } from '../src/revenue/feePeriods.js';

describe('feePeriods', () => {
  it('says which late fee periods are due', () => {
    expect(feePeriods(0, 0, 30, 100)).toEqual([]);
    expect(feePeriods(-4, 0, 30, 100)).toEqual([]);
    expect(feePeriods(1, 0, 30, 100)).toEqual([0]);
    expect(feePeriods(3, 3, 30, 100)).toEqual([]);
    expect(feePeriods(4, 3, 30, 0)).toEqual([0]);
    expect(feePeriods(33, 3, 30, 100)).toEqual([0]);
    expect(feePeriods(34, 3, 30, 100)).toEqual([0, 1]);
    expect(feePeriods(35, 3, null, 100)).toEqual([0]);
    expect(feePeriods(35, 3, null, 5)).toEqual([]);
    expect(feePeriods(35, 3, 30, 5)).toEqual([1]);
    expect(feePeriods(22, 0, 7, 1000)).toEqual([0, 1, 2, 3]);
  });
});

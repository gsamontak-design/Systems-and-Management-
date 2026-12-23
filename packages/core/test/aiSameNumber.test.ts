import { describe, expect, it } from 'vitest';
import { sameNumber } from '../src/aidoor/sameNumber.js';

describe('sameNumber', () => {
  it('finds a document by the number a person would type', () => {
    for (const asked of ['INV-12', 'inv 12', ' Inv12 ', '12', '#12', '0012', 'INV-0012']) {
      expect(sameNumber(asked, 'INV-12'), asked).toBe(true);
    }
  });
  it('never takes another number or another kind', () => {
    for (const asked of ['INV-112', '2', '1', '', '   ', 'INV-', 'SO-12', 'INV-12-3', '12 13']) {
      expect(sameNumber(asked, 'INV-12'), asked).toBe(false);
    }
  });
  it('works for orders', () => {
    expect(sameNumber('so1001', 'SO-1001')).toBe(true);
    expect(sameNumber('1001', 'SO-1001')).toBe(true);
    expect(sameNumber('INV-1001', 'SO-1001')).toBe(false);
  });
});

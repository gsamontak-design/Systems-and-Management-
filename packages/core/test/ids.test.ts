import { describe, expect, it } from 'vitest';
import { createIdGenerator, idTime, isId, newId } from '../src/util/ids.js';
import { isSamError } from '../src/errors.js';

const fixedRandom = (value: number) => (size: number) => new Uint8Array(size).fill(value);

describe('ids', () => {
  it('produces valid 26-character ids that encode their time', () => {
    const id = createIdGenerator({ now: () => 1_700_000_000_000 })();
    expect(id).toHaveLength(26);
    expect(isId(id)).toBe(true);
    expect(idTime(id)).toBe(1_700_000_000_000);
  });

  it('encodes known values exactly', () => {
    const gen = createIdGenerator({ now: () => 0, random: fixedRandom(0) });
    expect(gen()).toBe('00000000000000000000000000');
    const max = createIdGenerator({ now: () => 2 ** 48 - 1, random: fixedRandom(1) });
    expect(max()).toBe('7ZZZZZZZZZ1111111111111111');
  });

  it('is strictly increasing within the same millisecond', () => {
    const gen = createIdGenerator({ now: () => 5, random: fixedRandom(0) });
    const a = gen();
    const b = gen();
    const c = gen();
    expect(a < b && b < c).toBe(true);
    expect(b.endsWith('1')).toBe(true);
    expect(c.endsWith('2')).toBe(true);
  });

  it('stays increasing when the clock goes backwards', () => {
    let t = 1000;
    const gen = createIdGenerator({ now: () => t });
    const a = gen();
    t = 500;
    const b = gen();
    expect(b > a).toBe(true);
    expect(idTime(b)).toBe(1000);
  });

  it('carries across digits when incrementing', () => {
    const bytes = new Uint8Array(16).fill(0);
    bytes[15] = 31;
    const gen = createIdGenerator({ now: () => 1, random: () => bytes });
    gen();
    expect(gen().slice(10)).toBe('0000000000000010');
  });

  it('refuses to overflow the random part', () => {
    const gen = createIdGenerator({ now: () => 1, random: fixedRandom(31) });
    gen();
    expect(() => gen()).toThrow(expect.objectContaining({ code: 'ID_OVERFLOW' }));
  });

  it('rejects timestamps it cannot encode', () => {
    for (const bad of [-1, 2 ** 48, 1.5, Number.NaN]) {
      const gen = createIdGenerator({ now: () => bad });
      expect(() => gen()).toThrow(expect.objectContaining({ code: 'ID_OVERFLOW' }));
    }
  });

  it('rejects a short random source', () => {
    const gen = createIdGenerator({ random: () => new Uint8Array(3) });
    expect(() => gen()).toThrow(expect.objectContaining({ code: 'ID_OVERFLOW' }));
  });

  it('generates 100k unique, sorted ids with the default generator', () => {
    const ids = Array.from({ length: 100_000 }, () => newId());
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
  });

  it('validates id strings', () => {
    expect(isId('01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true);
    expect(isId('01arz3ndektsv4rrffq69g5fav')).toBe(false);
    expect(isId('81ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(false);
    expect(isId('01ARZ3NDEKTSV4RRFFQ69G5FAI')).toBe(false);
    expect(isId('short')).toBe(false);
    expect(isId(42)).toBe(false);
    try {
      idTime('nope');
      expect.unreachable();
    } catch (error) {
      expect(isSamError(error, 'ID_OVERFLOW')).toBe(true);
    }
  });
});

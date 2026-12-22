import { describe, expect, it } from 'vitest';
import { appToolName } from '../src/util/appToolName.js';

describe('appToolName', () => {
  it('makes safe names', () => {
    expect(appToolName('My Shop', 'list-Orders', new Set())).toBe('my_shop_list_orders');
    expect(appToolName('!!', '??', new Set())).toBe('app_tool');
    expect(appToolName('Café', '__x__', new Set())).toBe('caf_x');
  });
  it('keeps them unique and short', () => {
    expect(appToolName('a', 'b', new Set(['a_b']))).toBe('a_b_2');
    expect(appToolName('a', 'b', new Set(['a_b', 'a_b_2']))).toBe('a_b_3');
    const long = appToolName('x'.repeat(50), 'y'.repeat(90), new Set());
    expect(long).toBe(`${'x'.repeat(20)}_${'y'.repeat(35)}`);
    expect(appToolName('x'.repeat(50), 'y'.repeat(90), new Set([long]))).toBe(`${long}_2`);
  });
});

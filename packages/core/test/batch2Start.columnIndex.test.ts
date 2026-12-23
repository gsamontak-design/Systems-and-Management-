import { expect, it } from 'vitest';
import { columnIndex } from '../src/util/columnIndex.js';

it('turns a spreadsheet cell name into its column number, from 0', () => {
  expect(['A1', 'B12', 'Z3', 'AA1', 'AZ9', 'BA10', 'XFD1'].map(columnIndex)).toEqual([
    0, 1, 25, 26, 51, 52, 16383,
  ]);
  expect(['', '12', 'a1', 'A', 'A1B', 'XFE1', 'ZZZZ1'].map(columnIndex)).toEqual([
    -1, -1, -1, -1, -1, -1, -1,
  ]);
});

import { expect, it } from 'vitest';
import { factNames } from '../src/screens/DocumentFacts.js';

it('makes a name for each fact that later steps can use', () => {
  expect(
    factNames([
      'Invoice number',
      'Total',
      'total',
      'Fällig am',
      '2nd date',
      '合計',
      'File',
      'file',
    ]),
  ).toEqual(['invoiceNumber', 'total', 'total2', 'falligAm', 'fact5', 'fact6', 'file2', 'file3']);
});

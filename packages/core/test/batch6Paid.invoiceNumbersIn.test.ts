import { expect, it } from 'vitest';
import { invoiceNumbersIn } from '../src/util/invoiceNumbersIn.js';

it('finds the invoices a payment names', () => {
  expect(invoiceNumbersIn('Payment INV-1001')).toEqual([1001]);
  expect(invoiceNumbersIn('inv 1002, Inv1003 and INV–1004')).toEqual([1002, 1003, 1004]);
  expect(invoiceNumbersIn('INV-1001 INV-1001')).toEqual([1001]);
  expect(invoiceNumbersIn('INV-1001/1002')).toEqual([1001]);
  expect(invoiceNumbersIn('')).toEqual([]);
});

it('is not fooled by longer words and numbers', () => {
  expect(invoiceNumbersIn('1001')).toEqual([]);
  expect(invoiceNumbersIn('REINV-1001')).toEqual([]);
  expect(invoiceNumbersIn('INV-100123456789012')).toEqual([]);
  expect(invoiceNumbersIn('INVOICE of 1001')).toEqual([]);
});

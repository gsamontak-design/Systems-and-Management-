import { expect, it } from 'vitest';
import { isCardNumber } from '../src/util/isCardNumber.js';

it('knows card numbers from other long numbers', () => {
  for (const yes of [
    '4111 1111 1111 1111',
    '4111-1111-1111-1111',
    '378282246310005',
    '5555555555554444',
    '4222222222222',
  ])
    expect(isCardNumber(yes), yes).toBe(true);
  for (const no of [
    '',
    '4111 1111 1111 1112',
    'INV-1001',
    '0000000000000000',
    '4444444444444444',
    '1234567890123',
    '411111111111',
    '4111x111111111111',
    '41111111111111111111',
    '9111111111111111',
  ])
    expect(isCardNumber(no), no).toBe(false);
});

import { expect, it } from 'vitest';
import { isIban } from '../src/util/isIban.js';

it('knows bank account numbers (IBAN) by their check digits', () => {
  for (const yes of [
    'GB82 WEST 1234 5698 7654 32',
    'gb82west12345698765432',
    'DE89370400440532013000',
    'NO9386011117947',
  ])
    expect(isIban(yes), yes).toBe(true);
  for (const no of [
    '',
    'hello',
    'GB82 WEST 1234 5698 7654 33',
    'GB82',
    '82GBWEST12345698765432',
    'GB82-WEST-1234',
  ])
    expect(isIban(no), no).toBe(false);
});

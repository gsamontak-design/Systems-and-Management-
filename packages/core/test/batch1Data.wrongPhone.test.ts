import { expect, it } from 'vitest';
import { wrongPhone } from '../src/crm/wrongPhone.js';

it('says why a phone number looks wrong', () => {
  for (const [given, want] of [
    ['+14155550100', null],
    ['+44 20 7946 0958', null],
    ['', 'The phone has no numbers in it'],
    ['call me', 'The phone has no numbers in it'],
    ['12345', 'The phone is too short'],
    ['1234567890123456', 'The phone is too long'],
    ['+1 555 5555555', 'The phone looks made up'],
    ['0000000', 'The phone looks made up'],
    ['01234567890', 'The phone looks made up'],
    ['+19876543210', 'The phone looks made up'],
  ] as const) {
    expect(wrongPhone(given), given).toBe(want);
  }
});

import { describe, expect, it } from 'vitest';
import { isBlockedAddress } from '../src/forms/isBlockedAddress.js';

describe('isBlockedAddress', () => {
  it('matches a whole address, whatever its capitals', () => {
    expect(isBlockedAddress('Bad@Spam.example', ['bad@spam.example'])).toBe(true);
    expect(isBlockedAddress('good@spam.example', ['bad@spam.example'])).toBe(false);
  });
  it('matches a domain and the domains under it, but not look-alikes', () => {
    expect(isBlockedAddress('a@spam.example', ['spam.example'])).toBe(true);
    expect(isBlockedAddress('a@mail.spam.example', ['spam.example'])).toBe(true);
    expect(isBlockedAddress('a@notspam.example', ['spam.example'])).toBe(false);
    expect(isBlockedAddress('spam.example@good.example', ['spam.example'])).toBe(false);
    expect(isBlockedAddress('a@example', ['spam.example'])).toBe(false);
  });
  it('blocks nothing with an empty list or something that is not an address', () => {
    expect(isBlockedAddress('a@b.example', [])).toBe(false);
    expect(isBlockedAddress('spam.example', ['spam.example'])).toBe(false);
    expect(isBlockedAddress('', ['spam.example'])).toBe(false);
  });
});

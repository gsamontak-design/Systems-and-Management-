import { expect, it } from 'vitest';
import { isNeverSaved } from '../src/channels/neverSaved.js';

it('matches whole addresses, and domains with their subdomains', () => {
  expect(isNeverSaved('Ann@X.com', [' ann@x.com '])).toBe(true);
  expect(isNeverSaved('bann@x.com', ['ann@x.com'])).toBe(false);
  expect(isNeverSaved('a@x.com', ['X.com'])).toBe(true);
  expect(isNeverSaved('a@x.com', ['@x.com'])).toBe(true);
  expect(isNeverSaved('a@mail.x.com', ['x.com'])).toBe(true);
  expect(isNeverSaved('a@mail.x.com', ['@x.com'])).toBe(true);
  expect(isNeverSaved('a@notx.com', ['x.com'])).toBe(false);
  expect(isNeverSaved('a@x.com.evil.example', ['x.com'])).toBe(false);
  expect(isNeverSaved('"a@b"@x.com', ['x.com'])).toBe(true);
});

it('matches nothing for empty entries and things that are no address', () => {
  expect(isNeverSaved('a@x.com', ['', '  ', '@'])).toBe(false);
  expect(isNeverSaved('x.com', ['x.com'])).toBe(false);
  expect(isNeverSaved('a@x.com', [])).toBe(false);
});

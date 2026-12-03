import { describe, expect, it } from 'vitest';
import {
  companyDomainFromEmail,
  normalizeDomain,
  normalizeEmail,
  normalizePhone,
} from '../src/crm/normalize.js';

describe('normalizeEmail', () => {
  it.each([
    ['  Jane.Doe@Example.COM ', 'jane.doe@example.com'],
    ['a+tag@sub.example.co.uk', 'a+tag@sub.example.co.uk'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeEmail(raw)).toBe(expected);
  });

  it.each([
    '',
    'plain',
    'a@b',
    'a@@b.com',
    'a b@c.com',
    'a@-bad-.com',
    `${'x'.repeat(250)}@a.com`,
    'a@b.c',
  ])('rejects %j', (raw) => {
    expect(normalizeEmail(raw)).toBeNull();
  });
});

describe('normalizeDomain', () => {
  it.each([
    ['Example.com', 'example.com'],
    ['https://www.Example.com/about?x=1#top', 'example.com'],
    ['http://shop.example.co.uk:8080/', 'shop.example.co.uk'],
    ['example.com.', 'example.com'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeDomain(raw)).toBe(expected);
  });

  it.each(['', 'localhost', 'not a domain', '-x.com', 'x.c', '.com'])('rejects %j', (raw) => {
    expect(normalizeDomain(raw)).toBeNull();
  });
});

describe('normalizePhone', () => {
  it.each([
    ['+1 (415) 555-0100', '+14155550100'],
    ['0044 20 7946 0958', '+442079460958'],
    ['415.555.0100 x 23', '4155550100'],
    ['415-555-0100 ext. 7', '4155550100'],
    ['5550100', '5550100'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  it.each(['', '12345', '+1234567890123456', 'call me', '555-0100 abc', '1+5550100', '555#0100'])(
    'rejects %j',
    (raw) => {
      expect(normalizePhone(raw)).toBeNull();
    },
  );
});

describe('companyDomainFromEmail', () => {
  it('returns business domains and skips free mail', () => {
    expect(companyDomainFromEmail('jo@acme.io')).toBe('acme.io');
    expect(companyDomainFromEmail('jo@gmail.com')).toBeNull();
  });
});

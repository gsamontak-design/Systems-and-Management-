import { describe, expect, it } from 'vitest';
import { visitorNetwork } from '../src/visitorNetwork.js';

describe('visitorNetwork', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(visitorNetwork('203.0.113.9')).toBe('203.0.113.9');
    expect(visitorNetwork(' 203.0.113.9 ')).toBe('203.0.113.9');
  });
  it('keeps the first four groups of an IPv6 address', () => {
    expect(visitorNetwork('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2');
    expect(visitorNetwork('2001:DB8:1:2:ffff:4:5:6')).toBe('2001:db8:1:2');
  });
  it('fills in the zeros that :: leaves out', () => {
    expect(visitorNetwork('2001:db8::1')).toBe('2001:db8:0:0');
    expect(visitorNetwork('::1')).toBe('0:0:0:0');
    expect(visitorNetwork('2001:db8:1:2::')).toBe('2001:db8:1:2');
    expect(visitorNetwork('2001:db8:1:2:3::6')).toBe('2001:db8:1:2');
  });
});

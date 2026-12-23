import { describe, expect, it } from 'vitest';
import { robotsRules } from '../src/marketing/robotsRules.js';

describe('robotsRules', () => {
  it('finds the group for a program, ignoring case and comments', () => {
    const text =
      'User-agent: *\nDisallow: /private # secret\n\nUser-Agent: GoodBot\nAllow: /a\nDisallow: /\nCrawl-delay: 3\n';
    expect(robotsRules(text, 'goodbot')).toEqual({
      rules: [
        { allow: true, path: '/a' },
        { allow: false, path: '/' },
      ],
      delay: 3,
    });
    expect(robotsRules(text, 'other')).toEqual({
      rules: [{ allow: false, path: '/private' }],
      delay: null,
    });
  });
  it('shares rules between names listed together, and joins groups with the same name', () => {
    const text =
      'User-agent: a\r\nUser-agent: b\r\nDisallow: /x\r\nUser-agent: c\r\nDisallow: /y\r\nUser-agent: a\r\nDisallow: /z\r\n';
    expect(robotsRules(text, 'a').rules.map((r) => r.path)).toEqual(['/x', '/z']);
    expect(robotsRules(text, 'b').rules.map((r) => r.path)).toEqual(['/x']);
    expect(robotsRules(text, 'c').rules.map((r) => r.path)).toEqual(['/y']);
  });
  it('allows everything when nothing fits: no group, an empty rule, or not a robots file', () => {
    expect(robotsRules('', 'a')).toEqual({ rules: [], delay: null });
    expect(robotsRules('User-agent: *\nDisallow:\n', 'a').rules).toEqual([]);
    expect(robotsRules('<html>not found</html>', 'a').rules).toEqual([]);
    expect(robotsRules('Disallow: /early\nUser-agent: b\nDisallow: /', 'a').rules).toEqual([]);
    expect(robotsRules('User-agent: *\nCrawl-delay: soon\n', 'a').delay).toBeNull();
  });
  it('does not end a group at a line it does not know, such as Sitemap', () => {
    const text = 'User-agent: *\nSitemap: https://x.example/s.xml\nDisallow: /a\n';
    expect(robotsRules(text, 'a').rules).toEqual([{ allow: false, path: '/a' }]);
  });
});

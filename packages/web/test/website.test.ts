import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { tempDir } from '../../core/test/helpers.js';
import { buildWebsite, markdown } from '../website/build.js';

it('makes a whole website in which every link leads somewhere', () => {
  const out = tempDir('website');
  const files = buildWebsite(out, 'https://sam.example/');
  expect(files.length).toBeGreaterThan(20);
  const legal = readdirSync(join(out, 'legal')).filter((f) => f.endsWith('.html'));
  const titles = new Set<string>();
  for (const f of [...files, ...legal.map((l) => `legal/${l}`)]) {
    const html = readFileSync(join(out, f), 'utf8');
    for (const [, to = ''] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (/^(https:|mailto:)/.test(to)) continue;
      expect(existsSync(join(out, dirname(f), to)), `${f} -> ${to}`).toBe(true);
    }
    // Nothing runs on it, and nothing is fetched from another site.
    expect(html, f).not.toMatch(/<script(?! type="application\/ld\+json")|src="https?:/);
    expect(html.match(/<h1/g), f).toHaveLength(1);
    titles.add(/<title>(.*?)<\/title>/.exec(html)?.[1] ?? '');
  }
  expect(titles.size).toBe(files.length + legal.length);
  expect(readFileSync(join(out, 'sitemap.xml'), 'utf8')).toContain('https://sam.example/compare.html'); // prettier-ignore
  expect(readFileSync(join(out, 'index.html'), 'utf8')).toContain('rel="canonical" href="https://sam.example/"'); // prettier-ignore
  expect(() => buildWebsite(out, 'sam.example"><script>')).toThrow('like https://');
});

it('turns the comparison into a page, with every fact linked', () => {
  const html = markdown('# A <b>\n\n| x | y |\n| - | - |\n| 1 | [two][t] |\n\n- **a**\n  b\n- c\n\n[t]: https://t.example'); // prettier-ignore
  expect(html).toContain('<h1>A &#60;b&#62;</h1>');
  expect(html).toContain('<td><a href="https://t.example">two</a></td>');
  expect(html).toContain('<li><strong>a</strong> b</li><li>c</li>');
  expect(() => markdown('[x][nowhere]')).toThrow('nowhere');
});

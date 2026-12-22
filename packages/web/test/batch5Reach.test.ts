import { describe, expect, it } from 'vitest';
import {
  contrast,
  LAYOUTS,
  LOOKS,
  photoPlace,
  pictureSvg,
  readableOn,
  wrapWords,
  type Layout,
} from '../src/picture.js';

it('breaks words into lines that fit', () => {
  expect(wrapWords('Spring tulips are here', 12, 3)).toEqual(['Spring', 'tulips are', 'here']);
  expect(wrapWords('  ', 10, 2)).toEqual([]);
  expect(wrapWords('one two three four', 5, 2)).toEqual(['one', 'two…']);
  expect(wrapWords('abcdefghij kl', 4, 5)).toEqual(['abcd', 'efgh', 'ij', 'kl']);
  expect(wrapWords('abcd efgh ijkl', 4, 2)).toEqual(['abcd', 'efg…']);
});

describe('a picture', () => {
  const design = {
    colours: { back: '#ffffff', accent: '#fefefe' },
    heading: 'Tulips <script> & "more"',
    line: 'Come and see',
    button: 'Visit',
  };
  it('has the words as words, in every layout', () => {
    for (const layout of Object.keys(LAYOUTS) as Layout[]) {
      const svg = pictureSvg({ ...design, layout });
      expect(svg).not.toContain('<script');
      expect(svg).toContain('&lt;');
      expect(svg).toContain('Visit');
      expect(svg).toContain(`width="${String(LAYOUTS[layout].width)}"`);
    }
    const bare = pictureSvg({ ...design, layout: 'poster', button: ' ', line: '' });
    expect(bare).not.toContain('rx="42"');
  });
  it('leaves room for a photo, and nothing but colours gets into a colour', () => {
    expect(photoPlace('photo')).toMatchObject({ width: 1200, height: 540 });
    expect(photoPlace('banner')).toBeNull();
    const d = { ...design, layout: 'photo' as const };
    expect(pictureSvg(d, true).length).toBeLessThan(pictureSvg(d).length);
    const odd = { ...d, colours: { back: '"/><x', accent: 'red' } };
    expect(pictureSvg(odd)).not.toContain('<x');
  });
  it('can always be read', () => {
    for (const { colours } of Object.values(LOOKS)) {
      for (const c of [colours.back, colours.accent]) {
        expect(contrast(c, readableOn(c))).toBeGreaterThan(4.5);
      }
    }
  });
});

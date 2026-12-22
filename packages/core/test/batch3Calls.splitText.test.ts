import { describe, expect, it } from 'vitest';
import { splitText } from '../src/util/splitText.js';

describe('splitText', () => {
  it('cuts between sentences, never losing one', () => {
    expect(splitText('One two. Three four. Five.', 21)).toEqual(['One two. Three four.', 'Five.']);
    expect(splitText('Short.', 100)).toEqual(['Short.']);
    expect(splitText('A line\nanother line', 8)).toEqual(['A line', 'another', 'line']);
  });
  it('cuts a sentence that is too long between words, and a word that is too long anywhere', () => {
    expect(splitText('aaa bbb ccc ddd', 7)).toEqual(['aaa bbb', 'ccc ddd']);
    expect(splitText('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
  });
  it('gives nothing for nothing', () => {
    expect(splitText('  \n ', 10)).toEqual([]);
  });
});

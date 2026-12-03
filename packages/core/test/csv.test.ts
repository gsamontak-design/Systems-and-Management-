import { describe, expect, it } from 'vitest';
import { detectDelimiter, parseCsv } from '../src/util/csv.js';

describe('parseCsv', () => {
  it('parses plain rows with LF or CRLF and a trailing newline', () => {
    expect(parseCsv('a,b\n1,2\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a,b\r\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsv('a\r1\r')).toEqual([['a'], ['1']]);
  });

  it('handles quotes, escaped quotes, delimiters and newlines inside quotes', () => {
    expect(parseCsv('name,note\n"Doe, Jane","She said ""hi""\nthen left"\n')).toEqual([
      ['name', 'note'],
      ['Doe, Jane', 'She said "hi"\nthen left'],
    ]);
  });

  it('keeps empty fields and strips a byte order mark', () => {
    expect(parseCsv('﻿a,b,c\n,,\n"",x,')).toEqual([
      ['a', 'b', 'c'],
      ['', '', ''],
      ['', 'x', ''],
    ]);
  });

  it('skips blank lines and returns nothing for empty input', () => {
    expect(parseCsv('a\n\n1\n\n')).toEqual([['a'], ['1']]);
    expect(parseCsv('')).toEqual([]);
  });

  it('treats a quote in the middle of a field as text', () => {
    expect(parseCsv('5" screen,x')).toEqual([['5" screen', 'x']]);
  });

  it('rejects broken quoting', () => {
    expect(() => parseCsv('"open,1')).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    expect(() => parseCsv('"a"b,1')).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
  });

  it('detects ; and tab delimiters', () => {
    expect(detectDelimiter('a;b;c\n1;2;3')).toBe(';');
    expect(detectDelimiter('a\tb\n1\t2')).toBe('\t');
    expect(detectDelimiter('"x;y",b\n')).toBe(',');
    expect(detectDelimiter('single')).toBe(',');
    expect(parseCsv('a;b\n"1;5";2')).toEqual([
      ['a', 'b'],
      ['1;5', '2'],
    ]);
  });
});

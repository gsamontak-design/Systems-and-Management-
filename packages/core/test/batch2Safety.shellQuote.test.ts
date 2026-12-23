import { describe, expect, it } from 'vitest';
import { shellQuote } from '../src/util/shellQuote.js';

describe('655: text for the Mac’s Terminal', () => {
  it('puts any text safely inside single quotes for the Mac’s Terminal', () => {
    expect(shellQuote('abc')).toBe("'abc'");
    expect(shellQuote('/My Mac/a b')).toBe("'/My Mac/a b'");
    expect(shellQuote("it's $HOME `x`")).toBe("'it'\\''s $HOME `x`'");
    expect(shellQuote('')).toBe("''");
  });
});

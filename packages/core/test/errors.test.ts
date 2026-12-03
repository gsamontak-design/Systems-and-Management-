import { describe, expect, it } from 'vitest';
import { SamError, isSamError } from '../src/errors.js';

describe('SamError', () => {
  it('carries a code, message and cause', () => {
    const cause = new Error('root');
    const err = new SamError('CONFIG_INVALID', 'bad config', { cause });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('SamError');
    expect(err.code).toBe('CONFIG_INVALID');
    expect(err.message).toBe('bad config');
    expect(err.cause).toBe(cause);
  });

  it('isSamError matches by type and optional code', () => {
    const err = new SamError('DB_OPEN_FAILED', 'x');
    expect(isSamError(err)).toBe(true);
    expect(isSamError(err, 'DB_OPEN_FAILED')).toBe(true);
    expect(isSamError(err, 'CONFIG_INVALID')).toBe(false);
    expect(isSamError(new Error('x'))).toBe(false);
    expect(isSamError('nope')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { createCtx, timestamp } from '../src/crm/context.js';
import { openDatabase } from '../src/db/database.js';
import { isId } from '../src/util/ids.js';

describe('createCtx', () => {
  it('uses the real clock and id generator by default', () => {
    const ctx = createCtx(openDatabase(':memory:'));
    const before = Date.now();
    const at = Date.parse(timestamp(ctx));
    expect(at).toBeGreaterThanOrEqual(before);
    expect(isId(ctx.newId())).toBe(true);
  });
});

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '../crm/context.js';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function hmacSha256(secret: string, data: string | Buffer): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

/** Compares two strings in constant time so attackers can't guess secrets byte by byte. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** A per-workspace secret kept in workspace_meta, created on first use. */
export function workspaceSecret(ctx: Ctx, key: string): string {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  if (row !== undefined) return row.value;
  const value = randomToken();
  ctx.db.prepare('INSERT INTO workspace_meta (key, value) VALUES (?, ?)').run(key, value);
  return value;
}

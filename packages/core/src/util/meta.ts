import type { Ctx } from '../crm/context.js';

/** One setting or note of the workspace, kept as JSON; null while there is none. */
export function readMeta(ctx: Ctx, key: string): unknown {
  const raw = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(key) as
    string | undefined;
  return raw === undefined ? null : JSON.parse(raw);
}
export function writeMeta(ctx: Ctx, key: string, value: unknown): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, JSON.stringify(value));
}

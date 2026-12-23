import type { Ctx } from '../crm/context.js';

/** The line in an email that stands for a saved block (see savedBlocks.ts). */
export const SAVED = /^:: saved ([A-Za-z0-9_-]{1,64})$/;

/** The saved blocks an email uses. */
export const savedIn = (body: string): string[] => [
  ...new Set([...body.matchAll(/^:: saved ([A-Za-z0-9_-]{1,64})$/gm)].map((m) => m[1] ?? '')),
];

/**
 * An email's text with each saved block's own text in its place, as it is right now. A block
 * for one list only stays for that list. A saved block that is gone leaves nothing behind.
 */
export function expandSaved(ctx: Ctx, body: string): string {
  if (!body.includes(':: saved ')) return body;
  const read = ctx.db.prepare('SELECT body FROM email_saved_blocks WHERE id = ?').pluck();
  return body
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .flatMap((block) => {
      const lines = block.trim().split('\n');
      const id = SAVED.exec(lines.at(-1) ?? '')?.[1];
      if (id === undefined) return [block];
      const saved = read.get(id) as string | undefined;
      const who = lines.filter((l) => l.startsWith('%? '));
      return (saved ?? '')
        .split(/\n\s*\n/)
        .filter((b) => b.trim() !== '')
        .map((b) => [...who, b.trim()].join('\n'));
    })
    .join('\n\n');
}

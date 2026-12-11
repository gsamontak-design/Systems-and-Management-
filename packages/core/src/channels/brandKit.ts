import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';

/**
 * The business's brand for emails (like Mailchimp's and Canva's brand kits): colours, font
 * and logo that new emails start with. Kept in workspace_meta.
 */
const KEY = 'brand_kit';
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'must be a colour like #1d1d1f');
const brandSchema = z
  .object({
    bg: hex.optional(),
    card: hex.optional(),
    text: hex.optional(),
    accent: hex.optional(),
    font: z.enum(['sans', 'serif', 'rounded', 'modern', 'elegant']).optional(),
    /** The logo picture: `sam:<id>` (added in the designer) or an https address. */
    logo: z
      .string()
      .regex(
        /^(?:sam:[A-Za-z0-9_-]{6,64}|https:\/\/[^\s)]+)$/,
        'must be an added picture or https link',
      )
      .optional(),
  })
  .strict();
export type BrandKit = z.infer<typeof brandSchema>;

export function getBrandKit(ctx: Ctx): BrandKit {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? {} : (JSON.parse(row.value) as BrandKit);
}

export function saveBrandKit(ctx: Ctx, input: unknown): BrandKit {
  const v = parseInput(brandSchema, input, 'brand kit');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(v));
  return v;
}

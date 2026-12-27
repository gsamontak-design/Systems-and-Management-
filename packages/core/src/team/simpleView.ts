import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * The simple view: a short menu that fits the kind of business, for each person. It hides nothing
 * for good and takes no rights away: everything stays one click away under "Show more".
 */
export const SIMPLE_VIEWS = {
  bookings: ['contacts', 'bookings', 'inbox', 'money', 'prepaid', 'reviews'],
  visits: ['contacts', 'visits', 'quotes', 'money', 'inbox', 'reviews'],
  projects: ['contacts', 'deals', 'projects', 'quotes', 'money', 'inbox'],
  shop: ['contacts', 'products', 'stock', 'money', 'emails', 'inbox'],
  other: ['contacts', 'tasks', 'quotes', 'money', 'inbox', 'emails'],
} as const;

const viewSchema = z
  .object({
    kind: z.enum(Object.keys(SIMPLE_VIEWS) as (keyof typeof SIMPLE_VIEWS)[]),
    /** Pages this person put in the menu themselves. */
    kept: z.array(z.string().regex(/^[a-z-]{1,40}$/)).max(40),
  })
  .strict()
  .nullable();
export interface SimpleView {
  kind: keyof typeof SIMPLE_VIEWS;
  pages: string[];
  kept: string[];
}

const key = (userId: string) => `simple_view:${userId}`;

export function simpleView(ctx: Ctx, userId: string): SimpleView | null {
  const saved = readMeta(ctx, key(userId)) as z.infer<typeof viewSchema>;
  return saved === null
    ? null
    : { ...saved, pages: [...new Set([...SIMPLE_VIEWS[saved.kind], ...saved.kept])] };
}

/** Null brings the full menu back. */
export function saveSimpleView(ctx: Ctx, userId: string, input: unknown): SimpleView | null {
  writeMeta(ctx, key(userId), parseInput(viewSchema, input, 'simple view'));
  return simpleView(ctx, userId);
}

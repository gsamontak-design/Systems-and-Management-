import { z } from 'zod';
import { isSamError } from '../errors.js';
import type { Ctx } from './context.js';
import { mergeCompanies, mergeContacts } from './duplicates.js';
import { parseInput } from './validation.js';

const manySchema = z
  .object({
    type: z.enum(['contact', 'company']),
    groups: z
      .array(
        z
          .object({
            keepId: z.string().min(1),
            mergeIds: z.array(z.string().min(1)).min(1).max(50),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();
export type MergeManyInput = z.input<typeof manySchema>;

export interface MergeManyResult {
  merged: number;
  failed: { keepId: string; mergeId: string; reason: string }[];
}

/**
 * Merges a whole list of duplicates, each into the record chosen to keep. Every merge is
 * saved by itself, so one that fails is listed with the reason and loses nothing else.
 */
export function mergeMany(ctx: Ctx, input: MergeManyInput): MergeManyResult {
  const v = parseInput(manySchema, input, 'list of duplicates');
  const merge = v.type === 'contact' ? mergeContacts : mergeCompanies;
  const result: MergeManyResult = { merged: 0, failed: [] };
  for (const { keepId, mergeIds } of v.groups) {
    for (const mergeId of new Set(mergeIds)) {
      try {
        merge(ctx, keepId, mergeId);
        result.merged++;
      } catch (e) {
        result.failed.push({
          keepId,
          mergeId,
          reason: isSamError(e) ? e.message : 'Something went wrong, so these two were left as is',
        });
      }
    }
  }
  return result;
}

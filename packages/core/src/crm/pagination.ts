import { z } from 'zod';

export interface Page<T> {
  items: T[];
  /** Pass as `after` to get the next page; null when there are no more. */
  nextCursor: string | null;
}

export const pageInput = {
  limit: z.number().int().min(1).max(500).optional(),
  after: z.string().min(1).optional(),
  includeArchived: z.boolean().optional(),
};

export const DEFAULT_PAGE_SIZE = 50;

/** Rows must be fetched with `limit + 1` so we can tell whether another page exists. */
export function toPage<R extends { id: string }, T>(
  rows: R[],
  limit: number,
  map: (r: R) => T,
): Page<T> {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  return {
    items: pageRows.map(map),
    nextCursor: hasMore && last !== undefined ? last.id : null,
  };
}

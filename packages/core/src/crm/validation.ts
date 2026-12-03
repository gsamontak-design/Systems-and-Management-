import type { z } from 'zod';
import { SamError } from '../errors.js';

/** Parses input with a zod schema, turning failures into a VALIDATION SamError listing each issue. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
  what: string,
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({
      path: i.path.map(String).join('.'),
      message: i.message,
    }));
    throw new SamError(
      'VALIDATION',
      `Invalid ${what}: ${issues.map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`)).join('; ')}`,
      { details: { issues } },
    );
  }
  return result.data;
}

export function notFound(what: string, id: string): SamError {
  return new SamError('NOT_FOUND', `${what} ${id} was not found`, { details: { id } });
}

/** Escapes a user search term for use in a LIKE pattern with ESCAPE '\\'. */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Reading what an outside service answered, without trusting its shape or size. */
export type Json = Record<string, unknown>;
export const object = (v: unknown): Json =>
  typeof v === 'object' && v !== null ? (v as Json) : {};
export const string = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Reads at most `max` bytes; null when there are more. */
export async function readUpTo(res: Response, max: number): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > max) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

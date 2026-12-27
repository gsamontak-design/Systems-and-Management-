import { z } from 'zod';

/**
 * A small JPEG as a data address, for pages customers open. Large enough for a face or a
 * product, small enough to travel with every page.
 */
export const smallPicture = z
  .string()
  .max(40_000, 'is too large')
  .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/, 'is not a picture');

/** Its bytes and its size in pixels, or null when it isn't a whole JPEG. */
export function readJpeg(url: string): { bytes: Buffer; width: number; height: number } | null {
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  let at = 2;
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const mark = bytes[at + 1] ?? 0;
    // The frame header holds the size; C4, C8 and CC are tables that share its range.
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) {
      const [height, width] = [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 7)];
      // Browsers write three colours; anything else would print wrong.
      return bytes[at + 9] === 3 && width > 0 && height > 0 ? { bytes, width, height } : null;
    }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

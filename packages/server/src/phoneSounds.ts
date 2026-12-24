import { SamError } from '@sam/core';

/**
 * A recording that comes from a phone in small sealed pieces, one after another, as the relay
 * carries nothing larger. It waits in memory, so a broken-off one leaves nothing behind.
 */
const LONGEST_PAUSE_MS = 10 * 60_000;
/** Fits what the relay lets one phone send in an hour. */
export const MAX_PHONE_SOUND = 30 * 1024 * 1024;

const coming = new Map<string, { parts: Buffer[]; size: number; timer: NodeJS.Timeout }>();

function drop(phoneId: string): void {
  clearTimeout(coming.get(phoneId)?.timer);
  coming.delete(phoneId);
}

/** Takes the piece that starts at byte `at`; the first one begins a new recording. */
export function takeSoundPart(phoneId: string, at: unknown, data: unknown): { size: number } {
  if (at === 0) drop(phoneId);
  const had = coming.get(phoneId);
  const part = typeof data === 'string' ? Buffer.from(data, 'base64url') : Buffer.alloc(0);
  if (part.length === 0 || at !== (had?.size ?? 0)) {
    drop(phoneId);
    throw new SamError('CONFLICT', 'Sending broke off. Choose the recording again.');
  }
  const size = part.length + (had?.size ?? 0);
  if (size > MAX_PHONE_SOUND) {
    drop(phoneId);
    throw new SamError(
      'VALIDATION',
      'The recording is larger than 30 MB. Add it at your computer.',
    );
  }
  clearTimeout(had?.timer);
  const timer = setTimeout(() => coming.delete(phoneId), LONGEST_PAUSE_MS);
  timer.unref();
  coming.set(phoneId, { parts: [...(had?.parts ?? []), part], size, timer });
  return { size };
}

/** The whole recording, once; `size` is how large the phone says it is. */
export function wholeSound(phoneId: string, size: unknown): Buffer {
  const had = coming.get(phoneId);
  drop(phoneId);
  if (had === undefined || had.size !== size) {
    throw new SamError('CONFLICT', 'Sending broke off. Choose the recording again.');
  }
  return Buffer.concat(had.parts);
}

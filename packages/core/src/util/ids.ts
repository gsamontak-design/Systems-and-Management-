import { randomBytes } from 'node:crypto';
import { SamError } from '../errors.js';

/**
 * Time-sortable unique ids (ULID format: 10 chars of milliseconds + 16 chars of randomness,
 * Crockford base32). Ids made by one generator are strictly increasing, even within the same
 * millisecond or if the clock steps backwards, so they can order a contact's timeline.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIME_LEN = 10;
const RANDOM_LEN = 16;
const MAX_TIME = 2 ** 48 - 1;
const ID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export interface IdGeneratorOptions {
  now?: () => number;
  /** Returns `size` random bytes. */
  random?: (size: number) => Uint8Array;
}

export type IdGenerator = () => string;

function encodeTime(ms: number): string {
  if (!Number.isInteger(ms) || ms < 0 || ms > MAX_TIME) {
    throw new SamError('ID_OVERFLOW', `Timestamp ${ms} cannot be encoded in an id`);
  }
  let out = '';
  let rest = ms;
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

function randomDigits(random: (size: number) => Uint8Array): number[] {
  const bytes = random(RANDOM_LEN);
  if (bytes.length < RANDOM_LEN) {
    throw new SamError('ID_OVERFLOW', 'Random source returned too few bytes');
  }
  return Array.from(bytes.subarray(0, RANDOM_LEN), (b) => b % 32);
}

/** Adds one to a base32 digit array in place. Returns false if every digit was already 31. */
function increment(digits: number[]): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = digits[i] ?? 0;
    if (d < 31) {
      digits[i] = d + 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

export function createIdGenerator(options: IdGeneratorOptions = {}): IdGenerator {
  const now = options.now ?? Date.now;
  const random = options.random ?? ((size: number) => randomBytes(size));
  let lastTime = -1;
  let lastRandom: number[] = [];

  return () => {
    const time = now();
    if (time > lastTime) {
      lastTime = time;
      lastRandom = randomDigits(random);
    } else if (!increment(lastRandom)) {
      throw new SamError('ID_OVERFLOW', 'Too many ids generated in one millisecond');
    }
    return encodeTime(lastTime) + lastRandom.map((d) => ALPHABET.charAt(d)).join('');
  };
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** The millisecond timestamp an id was created at. */
export function idTime(id: string): number {
  if (!isId(id)) {
    throw new SamError('ID_OVERFLOW', `Not a valid id: ${JSON.stringify(id)}`);
  }
  let ms = 0;
  for (const ch of id.slice(0, TIME_LEN)) {
    ms = ms * 32 + ALPHABET.indexOf(ch);
  }
  return ms;
}

export const newId: IdGenerator = createIdGenerator();

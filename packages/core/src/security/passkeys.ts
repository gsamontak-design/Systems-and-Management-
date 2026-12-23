import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type JsonWebKey,
} from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import {
  getUser,
  startSession,
  tooManyTries,
  verifyPassword,
  type Session,
  type User,
} from '../team/users.js';
import { sha256 } from './secrets.js';

/**
 * Passkeys (WebAuthn): signing in with Touch ID, a phone or a security key instead of typing a
 * password. The password always keeps working, so losing a passkey never locks anyone out.
 *
 * The device proves two things at once, that it is there and that its owner unlocked it, so
 * a passkey counts as both steps of two-step sign-in. SAM only accepts an answer that was
 * made for this question, on SAM's own address, by a key it has saved.
 */
export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Row {
  id: string;
  user_id: string;
  name: string;
  credential_id: string;
  public_key: string;
  sign_count: number;
  created_at: string;
  last_used_at: string | null;
}

/** Browsers tie passkeys to a name, never to numbers like 127.0.0.1. */
export const PASSKEY_HOST = 'localhost';
const MINUTES = 5;
const MAX_WAITING = 200;

/** Questions waiting for an answer: each works once, for five minutes. */
const waiting = new Map<string, { until: number; userId: string | null }>();

function ask(ctx: Ctx, userId: string | null): string {
  const now = ctx.now().getTime();
  for (const [k, v] of waiting) if (v.until < now) waiting.delete(k);
  // Anyone can open the sign-in screen, so the oldest makes room.
  const oldest = waiting.keys().next().value;
  if (waiting.size >= MAX_WAITING && oldest !== undefined) waiting.delete(oldest);
  const challenge = randomBytes(32).toString('base64url');
  waiting.set(challenge, { until: now + MINUTES * 60_000, userId });
  return challenge;
}

const b64 = z
  .string()
  .min(1)
  .max(8000)
  .regex(/^[A-Za-z0-9_-]+$/);
const bytes = (text: string) => Buffer.from(text, 'base64url');

const refused = () =>
  new SamError('UNAUTHORIZED', 'That passkey did not work. Sign in with your password instead.');

const clientSchema = z.object({
  type: z.string(),
  challenge: z.string(),
  origin: z.string(),
  crossOrigin: z.boolean().optional(),
});

/** Checks what the browser says it was asked, and uses up the question. */
function checkClient(
  ctx: Ctx,
  data: Buffer,
  type: 'webauthn.create' | 'webauthn.get',
  origin: string,
  userId: string | null,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString('utf8'));
  } catch {
    throw refused();
  }
  const client = clientSchema.safeParse(parsed);
  if (!client.success) throw refused();
  const { challenge } = client.data;
  const question = waiting.get(challenge);
  waiting.delete(challenge);
  if (
    question === undefined ||
    question.until < ctx.now().getTime() ||
    question.userId !== userId ||
    client.data.type !== type ||
    client.data.origin !== origin ||
    client.data.crossOrigin === true ||
    new URL(origin).hostname !== PASSKEY_HOST
  ) {
    throw refused();
  }
}

const PRESENT = 0x01;
const UNLOCKED = 0x04;
const HAS_KEY = 0x40;

/** Checks the device's part: made for SAM's address, by someone who unlocked it. */
function checkDevice(data: Buffer): { flags: number; count: number } {
  if (data.length < 37) throw refused();
  const flags = data[32] ?? 0;
  if (
    !timingSafeEqual(data.subarray(0, 32), Buffer.from(sha256(PASSKEY_HOST), 'hex')) ||
    (flags & PRESENT) === 0 ||
    (flags & UNLOCKED) === 0
  ) {
    throw refused();
  }
  return { flags, count: data.readUInt32BE(33) };
}

/** ES256 (nearly every device) and RS256 (some Windows computers). */
export const PASSKEY_KINDS = [-7, -257] as const;

const fromRow = (r: Row): Passkey => ({
  id: r.id,
  name: r.name,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

const rows = (ctx: Ctx, userId: string) =>
  ctx.db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY id').all(userId) as Row[];

export const listPasskeys = (ctx: Ctx, userId: string): Passkey[] => rows(ctx, userId).map(fromRow);

function requireSelf(ctx: Ctx, user: User): void {
  if (ctx.actor?.kind !== 'user' || ctx.actor.id !== user.id) {
    throw new SamError('FORBIDDEN', 'People add passkeys for themselves');
  }
}

/** What the browser needs to make a passkey for `user`. */
export function startPasskey(ctx: Ctx, user: User) {
  requireSelf(ctx, user);
  return {
    challenge: ask(ctx, user.id),
    host: PASSKEY_HOST,
    kinds: PASSKEY_KINDS,
    user: { id: Buffer.from(user.id).toString('base64url'), name: user.email, label: user.name },
    have: rows(ctx, user.id).map((r) => r.credential_id),
  };
}

const newSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    /** Asked again, so an unlocked screen is not enough to add a way in. */
    password: z.string().min(1).max(200),
    id: b64,
    clientData: b64,
    device: b64,
    publicKey: b64,
  })
  .strict();

/** Asks for the password once more, so an unlocked screen is not enough. */
export function provePassword(ctx: Ctx, user: User, password: string, doing: string): void {
  if (tooManyTries(ctx, 'passkey.failed', user.id)) {
    throw new SamError('RATE_LIMITED', 'Too many wrong passwords; try again in 15 minutes');
  }
  const hash = ctx.db
    .prepare('SELECT password_hash FROM users WHERE id = ?')
    .pluck()
    .get(user.id) as string;
  if (!verifyPassword(password, hash)) {
    failed(ctx, user, `Wrong password while ${doing}`);
    throw new SamError('FORBIDDEN', 'The current password is not right');
  }
}

/** Saves a passkey the browser just made. `origin` is the address SAM is open at. */
export function addPasskey(
  ctx: Ctx,
  user: User,
  input: z.input<typeof newSchema>,
  origin: string,
): Passkey {
  requireSelf(ctx, user);
  const v = parseInput(newSchema, input, 'passkey');
  provePassword(ctx, user, v.password, 'adding a passkey');
  checkClient(ctx, bytes(v.clientData), 'webauthn.create', origin, user.id);
  const device = bytes(v.device);
  const { flags, count } = checkDevice(device);
  // After the 37 checked bytes: 16 for the kind of device, 2 for the length of the id, the id.
  const id = bytes(v.id);
  if (
    (flags & HAS_KEY) === 0 ||
    device.length < 55 + id.length ||
    device.readUInt16BE(53) !== id.length ||
    !device.subarray(55, 55 + id.length).equals(id)
  ) {
    throw refused();
  }
  const key = readKey(v.publicKey);
  if (ctx.db.prepare('SELECT 1 FROM passkeys WHERE credential_id = ?').get(v.id) !== undefined) {
    throw new SamError('CONFLICT', 'That passkey is already saved');
  }
  const newId = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO passkeys (id, user_id, name, credential_id, public_key, sign_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(newId, user.id, v.name, v.id, JSON.stringify(key), count, timestamp(ctx));
    audit(ctx, {
      action: 'passkey.added',
      objectType: 'user',
      objectId: user.id,
      summary: `${user.name} added the passkey “${v.name}”`,
    });
  })();
  return fromRow(ctx.db.prepare('SELECT * FROM passkeys WHERE id = ?').get(newId) as Row);
}

/** Only the two kinds SAM asks for, and no short RSA keys. */
function readKey(spki: string): JsonWebKey {
  try {
    const key = createPublicKey({ key: bytes(spki), format: 'der', type: 'spki' });
    const d = key.asymmetricKeyDetails;
    if (
      (key.asymmetricKeyType === 'ec' && d?.namedCurve === 'prime256v1') ||
      (key.asymmetricKeyType === 'rsa' && (d?.modulusLength ?? 0) >= 2048)
    ) {
      return key.export({ format: 'jwk' });
    }
  } catch {
    // Falls through: not a key at all.
  }
  throw new SamError('VALIDATION', 'SAM can’t use this kind of passkey. Try another device.');
}

export function removePasskey(ctx: Ctx, user: User, id: string): void {
  requireSelf(ctx, user);
  const row = rows(ctx, user.id).find((r) => r.id === id);
  if (row === undefined) throw notFound('Passkey', id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM passkeys WHERE id = ?').run(id);
    audit(ctx, {
      action: 'passkey.removed',
      objectType: 'user',
      objectId: user.id,
      summary: `${user.name} removed the passkey “${row.name}”`,
    });
  })();
}

/** What the browser needs to sign someone in; it says nothing about who has an account. */
export const startPasskeyLogin = (ctx: Ctx) => ({
  challenge: ask(ctx, null),
  host: PASSKEY_HOST,
});

const loginSchema = z.object({ id: b64, clientData: b64, device: b64, signature: b64 }).strict();

function failed(ctx: Ctx, user: User, summary: string): void {
  audit(ctx, { action: 'passkey.failed', objectType: 'user', objectId: user.id, summary });
}

/** Signs someone in with a passkey they saved earlier. */
export function passkeyLogin(
  ctx: Ctx,
  input: z.input<typeof loginSchema>,
  origin: string,
): Session {
  const v = parseInput(loginSchema, input, 'passkey');
  const clientData = bytes(v.clientData);
  checkClient(ctx, clientData, 'webauthn.get', origin, null);
  const device = bytes(v.device);
  const { count } = checkDevice(device);
  const row = ctx.db.prepare('SELECT * FROM passkeys WHERE credential_id = ?').get(v.id) as
    Row | undefined;
  if (row === undefined) throw refused();
  const user = getUser(ctx, row.user_id);
  const signed = Buffer.concat([device, createHash('sha256').update(clientData).digest()]);
  const key = createPublicKey({ key: JSON.parse(row.public_key) as JsonWebKey, format: 'jwk' });
  if (!verify('sha256', signed, key, bytes(v.signature))) {
    failed(ctx, user, `A passkey for ${user.name} gave a wrong answer`);
    throw refused();
  }
  // Devices that count must count up; one that doesn't may be a copy.
  if ((count > 0 || row.sign_count > 0) && count <= row.sign_count) {
    failed(ctx, user, `The passkey “${row.name}” may have been copied, so it was refused`);
    throw refused();
  }
  if (user.disabledAt !== null) throw refused();
  return ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?')
      .run(count, timestamp(ctx), row.id);
    return startSession(ctx, user.id, 'signed in with a passkey');
  })();
}

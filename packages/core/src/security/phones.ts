import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import type { Db } from '../db/database.js';
import { audit } from '../team/audit.js';
import { can, getUser, hashPassword, verifyPassword, type User } from '../team/users.js';
import { getDoor } from './outsideAccess.js';
import { readSecret, saveSecret } from './secretBox.js';
import { randomToken } from './secrets.js';

/**
 * Phones that show a little of SAM through the relay. A phone is paired with a code from this
 * computer's screen; from it both work out keys the relay never sees, and agree on a lasting
 * one with a fresh exchange, so not even the code opens what was said later. Every message is
 * sealed and numbered, and answered here, as the person whose phone it is.
 */
export interface Phone {
  id: string;
  userId: string;
  userName: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  cutOffAt: string | null;
  cutOffWhy: string | null;
  notifies: boolean;
  /** Whether names and words show on its lock screen; off unless its owner chose it. */
  details: boolean;
}

interface Row {
  id: string;
  user_id: string;
  user_name: string;
  disabled_at: string | null;
  name: string;
  channel: string;
  pin_hash: string | null;
  wrong_pins: number;
  last_number: number;
  unlocked_until: string | null;
  push: string | null;
  push_details: number;
  told_until: string;
  created_at: string;
  last_seen_at: string | null;
  cut_off_at: string | null;
  cut_off_why: string | null;
}

const SELECT = `SELECT p.*, u.name AS user_name, u.disabled_at FROM phones p
  JOIN users u ON u.id = p.user_id`;

const fromRow = (r: Row): Phone => ({
  id: r.id,
  userId: r.user_id,
  userName: r.user_name,
  name: r.name,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  cutOffAt: r.cut_off_at,
  cutOffWhy: r.cut_off_why,
  notifies: r.push !== null,
  details: r.push_details === 1,
});

// ---- Sealing (the phone's page has the twin of this, packages/relay/src/phoneApp.ts) --------

/** Must match the phone's page. */
const PAIR_INFO = 'sam-phone-pair-v1';
const PHONE_INFO = 'sam-phone-v1';

function sealBox(key: Buffer, label: string, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(label));
  const data = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]);
  return Buffer.concat([iv, data]).toString('base64url');
}

function openBox(key: Buffer, label: string, box: string): unknown {
  try {
    const bytes = Buffer.from(box, 'base64url');
    const d = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    d.setAAD(Buffer.from(label));
    d.setAuthTag(bytes.subarray(-16));
    return JSON.parse(
      Buffer.concat([d.update(bytes.subarray(12, -16)), d.final()]).toString('utf8'),
    ) as unknown;
  } catch (error) {
    throw new SamError('UNAUTHORIZED', 'That message is not from a paired phone', { cause: error });
  }
}

// ---- Pairing --------------------------------------------------------------------------------

/** No I, L, O or U, which are easily read as something else. 32 letters are 5 bits each. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LETTERS = 20;
const PAIR_MS = 10 * 60_000;

interface Pairing {
  userId: string;
  key: Buffer;
  until: number;
  /** The phone that used it. */
  phoneId: string | null;
}
// Only in memory: a code is worth nothing after ten minutes, so it is never written down.
const pairings = new WeakMap<Db, Map<string, Pairing>>();

function pairingsOf(ctx: Ctx): Map<string, Pairing> {
  const all = pairings.get(ctx.db) ?? new Map<string, Pairing>();
  pairings.set(ctx.db, all);
  for (const [id, p] of all) if (p.until <= ctx.now().getTime()) all.delete(id);
  return all;
}

/** What the relay may know of a code (where to deliver), and the key it may not. */
export function pairingKeys(code: string): { id: string; key: Buffer } {
  const out = Buffer.from(hkdfSync('sha256', code.replace(/-/g, ''), '', PAIR_INFO, 48));
  return { id: `pair-${out.subarray(0, 16).toString('hex')}`, key: out.subarray(16) };
}

/** Makes a code for `user`'s own phone. An earlier unused one stops working. */
export function startPairing(ctx: Ctx, user: User): { id: string; code: string; until: string } {
  if (!getDoor(ctx, 'phones').open) {
    throw new SamError('CONFLICT', 'The owner has not switched phones on');
  }
  const all = pairingsOf(ctx);
  for (const [id, p] of all) if (p.userId === user.id && p.phoneId === null) all.delete(id);
  const letters = [...randomBytes(CODE_LETTERS)].map((b) => ALPHABET[b % 32] ?? '').join('');
  const code = (letters.match(/.{4}/g) ?? []).join('-');
  const { id, key } = pairingKeys(code);
  const until = ctx.now().getTime() + PAIR_MS;
  all.set(id, { userId: user.id, key, until, phoneId: null });
  return { id, code, until: new Date(until).toISOString() };
}

/** Whether a code was used yet, for the screen that shows it. */
export function pairingState(ctx: Ctx, user: User, id: string): 'waiting' | 'paired' | 'over' {
  const p = pairingsOf(ctx).get(id);
  if (p?.userId !== user.id) return 'over';
  return p.phoneId === null ? 'waiting' : 'paired';
}

const helloSchema = z
  .object({
    key: z.object({ x: z.string().max(60), y: z.string().max(60) }).strict(),
    name: z.string().trim().min(1).max(60),
  })
  .strict();

/** Answers a phone that knows the code. Works once. */
export function finishPairing(ctx: Ctx, id: string, box: string): string {
  const p = pairingsOf(ctx).get(id);
  if (p?.phoneId !== null || !getDoor(ctx, 'phones').open) {
    throw new SamError('NOT_FOUND', 'That code does not work any more. Make a new one in SAM.');
  }
  const hello = parseInput(helloSchema, openBox(p.key, 'pair:up', box), 'phone');
  const user = getUser(ctx, p.userId);
  if (user.disabledAt !== null) throw notFound('Code', id);
  const mine = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let shared: Buffer;
  try {
    shared = diffieHellman({
      privateKey: mine.privateKey,
      publicKey: createPublicKey({ key: { kty: 'EC', crv: 'P-256', ...hello.key }, format: 'jwk' }),
    });
  } catch (error) {
    throw new SamError('VALIDATION', 'The phone sent a key that is not valid', { cause: error });
  }
  const phoneId = ctx.newId();
  const channel = randomToken(16);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO phones (id, user_id, name, channel, told_until, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(phoneId, user.id, hello.name, channel, at, at);
    saveSecret(
      ctx,
      `phone:${phoneId}`,
      Buffer.from(hkdfSync('sha256', shared, '', PHONE_INFO, 32)).toString('base64url'),
    );
    audit(ctx, {
      action: 'phone.paired',
      objectType: 'phone',
      objectId: phoneId,
      summary: `Paired the phone “${hello.name}” for ${user.name}`,
    });
  })();
  p.phoneId = phoneId;
  const { x, y } = mine.publicKey.export({ format: 'jwk' });
  return sealBox(p.key, 'pair:down', { key: { x, y }, channel });
}

// ---- Messages -------------------------------------------------------------------------------

/** After this long without a tap the PIN is asked again. */
const UNLOCKED_MS = 10 * 60_000;
export const MAX_WRONG_PINS = 5;

const messageSchema = z
  .object({
    n: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    op: z.string().min(1).max(40),
    args: z.record(z.string(), z.unknown()),
  })
  .strict();

export interface PhoneMessage {
  phoneId: string;
  user: User;
  op: string;
  args: Record<string, unknown>;
  hasPin: boolean;
  unlocked: boolean;
  /** Seals the answer to this very message. */
  answer: (value: Record<string, unknown>) => string;
}

const keyOf = (ctx: Ctx, id: string): Buffer | null => {
  const saved = readSecret(ctx, `phone:${id}`);
  return saved === null ? null : Buffer.from(saved, 'base64url');
};

/** Opens a phone's message. One that was changed, repeated or comes from a cut-off phone fails. */
export function openPhoneMessage(ctx: Ctx, channel: string, box: string): PhoneMessage {
  const row = ctx.db.prepare(`${SELECT} WHERE p.channel = ?`).get(channel) as Row | undefined;
  const key = row === undefined ? null : keyOf(ctx, row.id);
  if (row === undefined || key === null || row.cut_off_at !== null || row.disabled_at !== null) {
    throw new SamError('NOT_FOUND', 'This phone is not connected to SAM any more');
  }
  const m = parseInput(messageSchema, openBox(key, `up:${channel}`, box), 'message');
  const now = ctx.now().getTime();
  const unlocked = row.unlocked_until !== null && Date.parse(row.unlocked_until) > now;
  const fresh = ctx.db
    .prepare(
      `UPDATE phones SET last_number = @n, last_seen_at = @at,
         unlocked_until = CASE WHEN @unlocked = 1 THEN @until ELSE NULL END
       WHERE id = @id AND last_number < @n`,
    )
    .run({
      n: m.n,
      at: timestamp(ctx),
      unlocked: unlocked ? 1 : 0,
      until: new Date(now + UNLOCKED_MS).toISOString(),
      id: row.id,
    }).changes;
  if (fresh === 0) throw new SamError('CONFLICT', 'That message was already used');
  return {
    phoneId: row.id,
    user: getUser(ctx, row.user_id),
    op: m.op,
    args: m.args,
    hasPin: row.pin_hash !== null,
    unlocked,
    answer: (value) => sealBox(key, `down:${channel}`, { ...value, n: m.n }),
  };
}

const pinSchema = z.string().regex(/^\d{6,12}$/, 'use 6 to 12 digits');

const EASY = '01234567890 09876543210';
/** The phone's first message chooses its PIN; it can't be changed without pairing again. */
export function choosePhonePin(ctx: Ctx, id: string, pin: unknown): void {
  const v = parseInput(pinSchema, pin, 'PIN');
  if (new Set(v).size < 3 || EASY.includes(v)) {
    throw new SamError('VALIDATION', 'That PIN is easy to guess. Choose another.');
  }
  const done = ctx.db
    .prepare('UPDATE phones SET pin_hash = ?, unlocked_until = ? WHERE id = ? AND pin_hash IS NULL')
    .run(hashPassword(v), new Date(ctx.now().getTime() + UNLOCKED_MS).toISOString(), id).changes;
  if (done === 0) throw new SamError('CONFLICT', 'This phone already has a PIN');
}

/** Checks the PIN. The fifth wrong one in a row cuts the phone off. Returns the tries left. */
export function unlockPhone(ctx: Ctx, id: string, pin: unknown): { ok: boolean; left: number } {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as Row;
  if (row.pin_hash !== null && typeof pin === 'string' && verifyPassword(pin, row.pin_hash)) {
    ctx.db
      .prepare('UPDATE phones SET wrong_pins = 0, unlocked_until = ? WHERE id = ?')
      .run(new Date(ctx.now().getTime() + UNLOCKED_MS).toISOString(), id);
    return { ok: true, left: MAX_WRONG_PINS };
  }
  ctx.db.prepare('UPDATE phones SET wrong_pins = wrong_pins + 1 WHERE id = ?').run(id);
  const left = MAX_WRONG_PINS - row.wrong_pins - 1;
  if (left <= 0) cutOff(ctx, row, 'The wrong PIN was typed five times');
  return { ok: false, left: Math.max(left, 0) };
}

export function lockPhone(ctx: Ctx, id: string): void {
  ctx.db.prepare('UPDATE phones SET unlocked_until = NULL WHERE id = ?').run(id);
}

// ---- Listing and cutting off ----------------------------------------------------------------

/** A person's own phones; for the owner, everyone's. */
export function listPhones(ctx: Ctx, user: User): Phone[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE ? = 1 OR p.user_id = ? ORDER BY p.cut_off_at IS NOT NULL, p.id DESC`,
      )
      .all(can(user, 'manage_team') ? 1 : 0, user.id) as Row[]
  ).map(fromRow);
}

function cutOff(ctx: Ctx, row: Row, why: string): void {
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE phones SET cut_off_at = ?, cut_off_why = ?, push = NULL, unlocked_until = NULL
         WHERE id = ?`,
      )
      .run(timestamp(ctx), why, row.id);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(`phone:${row.id}`);
    audit(ctx, {
      action: 'phone.cut_off',
      objectType: 'phone',
      objectId: row.id,
      summary: `Cut off the phone “${row.name}” of ${row.user_name}: ${why}`,
    });
  })();
}

/** Cuts a phone off for good: its key is destroyed, so nothing it sends can be opened again. */
export function cutOffPhone(ctx: Ctx, user: User, id: string): void {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as Row | undefined;
  if (row === undefined || (row.user_id !== user.id && !can(user, 'manage_team'))) {
    throw notFound('Phone', id);
  }
  if (row.cut_off_at === null) cutOff(ctx, row, `${user.name} pressed “Cut off”`);
}

/** Cuts off the phones of people whose sign-in was turned off. */
export function cutOffLeavers(ctx: Ctx): void {
  const rows = ctx.db
    .prepare(`${SELECT} WHERE p.cut_off_at IS NULL AND u.disabled_at IS NOT NULL`)
    .all() as Row[];
  for (const r of rows) cutOff(ctx, r, `${r.user_name} can’t sign in any more`);
}

// ---- Notifications --------------------------------------------------------------------------

const b64 = (bytes: number) =>
  z
    .string()
    .max(200)
    .refine((v) => Buffer.from(v, 'base64url').length === bytes, 'not a key');
const pushSchema = z
  .object({
    endpoint: z.url({ protocol: /^https$/ }).max(1000),
    p256dh: b64(65),
    auth: b64(16),
  })
  .strict();
export type PushTarget = z.infer<typeof pushSchema>;

/** Saves where the phone hears about news, or null to stop. */
export function setPhonePush(ctx: Ctx, id: string, target: unknown, details: boolean): void {
  const v = target === null ? null : parseInput(pushSchema, target, 'notification address');
  ctx.db
    .prepare('UPDATE phones SET push = ?, push_details = ?, told_until = ? WHERE id = ?')
    .run(v === null ? null : JSON.stringify(v), details ? 1 : 0, timestamp(ctx), id);
}

export interface PushPhone {
  id: string;
  user: User;
  target: PushTarget;
  details: boolean;
  toldUntil: string;
}

/** The phones to tell about news, never one that is cut off or whose person has left. */
export function phonesToTell(ctx: Ctx): PushPhone[] {
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE p.push IS NOT NULL AND p.cut_off_at IS NULL AND u.disabled_at IS NULL
         ORDER BY p.id`,
      )
      .all() as Row[]
  ).map((r) => ({
    id: r.id,
    user: getUser(ctx, r.user_id),
    target: JSON.parse(r.push ?? '') as PushTarget,
    details: r.push_details === 1,
    toldUntil: r.told_until,
  }));
}

export function phoneTold(ctx: Ctx, id: string, until: string): void {
  ctx.db.prepare('UPDATE phones SET told_until = ? WHERE id = ?').run(until, id);
}

/** The phone's browser gave its address up: it hears nothing until it asks again. */
export function dropPush(ctx: Ctx, id: string): void {
  ctx.db.prepare('UPDATE phones SET push = NULL WHERE id = ?').run(id);
}

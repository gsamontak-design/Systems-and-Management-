import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Actor, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { randomToken, sha256 } from '../security/secrets.js';
import { matchTotp } from '../security/totp.js';
import { audit } from './audit.js';

/**
 * The people who use SAM and what each may do.
 *   owner   everything, including the team and API keys (there is always at least one)
 *   admin   everything except the team: settings, automations, sending, deleting
 *   staff   day-to-day work: look things up and change customer records
 *   viewer  look only
 */
export const ROLES = ['owner', 'admin', 'staff', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'read',
  'write',
  'delete',
  'send',
  'automate',
  'configure',
  'manage_team',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const GRANTS: Record<Role, readonly Permission[]> = {
  owner: PERMISSIONS,
  admin: ['read', 'write', 'delete', 'send', 'automate', 'configure'],
  staff: ['read', 'write'],
  viewer: ['read'],
};

export function can(role: Role, permission: Permission): boolean {
  return GRANTS[role].includes(permission);
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  disabledAt: string | null;
  /** Signs in with a code from an authenticator app as well as the password. */
  twoStepOn: boolean;
  /** Their own time zone; null follows the business's. */
  timezone: string | null;
  /** The days away, both included, and who takes new work meanwhile (see away.ts). */
  awayFrom: string | null;
  awayUntil: string | null;
  standInId: string | null;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
  disabled_at: string | null;
  two_step_secret?: string | null;
  two_step_on_at?: string | null;
  two_step_used_step?: number | null;
  two_step_recovery?: string | null;
  timezone?: string | null;
  away_from?: string | null;
  away_until?: string | null;
  stand_in_id?: string | null;
}

function fromRow(r: UserRow): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    role: r.role,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastLoginAt: r.last_login_at,
    disabledAt: r.disabled_at,
    twoStepOn: r.two_step_on_at != null,
    timezone: r.timezone ?? null,
    awayFrom: r.away_from ?? null,
    awayUntil: r.away_until ?? null,
    standInId: r.stand_in_id ?? null,
  };
}

// ---- Passwords ------------------------------------------------------------------------------

const SCRYPT = { N: 16_384, r: 8, p: 1 } as const;

/** Hashes a password with scrypt and a random salt, in a self-describing format. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFKC'), salt, 32, SCRYPT);
  return `scrypt$${String(SCRYPT.N)}$${String(SCRYPT.r)}$${String(SCRYPT.p)}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const expected = Buffer.from(parts[5] ?? '', 'base64url');
  if (N === undefined || r === undefined || p === undefined || expected.length !== 32) return false;
  const got = scryptSync(password.normalize('NFKC'), salt, 32, { N, r, p });
  return timingSafeEqual(got, expected);
}

const passwordSchema = z
  .string()
  .min(10, 'use at least 10 characters')
  .max(200)
  .refine((p) => new Set(p).size >= 4, 'use more different characters');

const userSchema = z
  .object({
    email: z.email().max(200),
    name: z.string().trim().min(1).max(100),
    role: z.enum(ROLES),
    password: passwordSchema,
  })
  .strict();

export type UserInput = z.input<typeof userSchema>;

/** Stops anyone but an owner (or SAM's own setup) from managing the team. */
export function requireTeamManager(ctx: Ctx): void {
  const a = ctx.actor;
  if (a === undefined || a.kind === 'system') return;
  if (a.kind === 'user' && a.id !== null) {
    const u = findUser(ctx, a.id);
    if (u !== null && u.disabledAt === null && can(u.role, 'manage_team')) return;
  }
  throw new SamError('FORBIDDEN', 'Only an owner can change the team');
}

function findUser(ctx: Ctx, id: string): User | null {
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return row === undefined ? null : fromRow(row);
}

export function getUser(ctx: Ctx, id: string): User {
  const u = findUser(ctx, id);
  if (u === null) throw notFound('User', id);
  return u;
}

export function listUsers(ctx: Ctx): User[] {
  return (ctx.db.prepare('SELECT * FROM users ORDER BY name, id').all() as UserRow[]).map(fromRow);
}

export function findUserByEmail(ctx: Ctx, email: string): User | null {
  const row = ctx.db
    .prepare('SELECT * FROM users WHERE email = ?')
    .get(email.trim().toLowerCase()) as UserRow | undefined;
  return row === undefined ? null : fromRow(row);
}

/** The first owner, made during setup. Refused once anyone exists. */
export function createFirstOwner(ctx: Ctx, input: Omit<UserInput, 'role'>): User {
  if ((ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n > 0) {
    throw new SamError('CONFLICT', 'SAM already has users; an owner must add new ones');
  }
  return insertUser(ctx, { ...input, role: 'owner' });
}

export function createUser(ctx: Ctx, input: UserInput): User {
  requireTeamManager(ctx);
  return insertUser(ctx, input);
}

function insertUser(ctx: Ctx, input: UserInput): User {
  const v = parseInput(userSchema, input, 'user');
  const email = v.email.toLowerCase();
  if (findUserByEmail(ctx, email) !== null) {
    throw new SamError('CONFLICT', `${email} already has a login`);
  }
  const at = timestamp(ctx);
  const row: UserRow = {
    id: ctx.newId(),
    email,
    name: v.name,
    role: v.role,
    password_hash: hashPassword(v.password),
    created_at: at,
    updated_at: at,
    last_login_at: null,
    disabled_at: null,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at)
         VALUES (@id, @email, @name, @role, @password_hash, @created_at, @updated_at)`,
      )
      .run(row);
    audit(ctx, {
      action: 'user.created',
      objectType: 'user',
      objectId: row.id,
      summary: `Added ${v.name} (${email}) as ${v.role}`,
    });
  })();
  return fromRow(row);
}

function activeOwners(ctx: Ctx, except: string): number {
  return (
    ctx.db
      .prepare(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL AND id <> ?",
      )
      .get(except) as { n: number }
  ).n;
}

/** Changes someone's name or role. The last owner can't be demoted. */
export function updateUser(ctx: Ctx, id: string, patch: { name?: string; role?: Role }): User {
  requireTeamManager(ctx);
  const u = getUser(ctx, id);
  const v = parseInput(userSchema.pick({ name: true, role: true }).partial(), patch, 'user');
  const role = v.role ?? u.role;
  if (u.role === 'owner' && role !== 'owner' && activeOwners(ctx, id) === 0) {
    throw new SamError('CONFLICT', 'SAM needs at least one owner; make someone else owner first');
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE users SET name = ?, role = ?, updated_at = ? WHERE id = ?')
      .run(v.name ?? u.name, role, timestamp(ctx), id);
    if (role !== u.role) {
      audit(ctx, {
        action: 'user.role_changed',
        objectType: 'user',
        objectId: id,
        summary: `${v.name ?? u.name} is now ${role} (was ${u.role})`,
      });
    }
  })();
  return getUser(ctx, id);
}

/** Turns a login off (or back on). Turning off also ends their sessions. */
export function setUserDisabled(ctx: Ctx, id: string, disabled: boolean): User {
  requireTeamManager(ctx);
  const u = getUser(ctx, id);
  if (disabled && u.role === 'owner' && activeOwners(ctx, id) === 0) {
    throw new SamError('CONFLICT', 'The last owner cannot be turned off');
  }
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE users SET disabled_at = ?, updated_at = ? WHERE id = ?')
      .run(disabled ? (u.disabledAt ?? at) : null, at, id);
    if (disabled) {
      ctx.db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(at, id);
    }
    audit(ctx, {
      action: disabled ? 'user.disabled' : 'user.enabled',
      objectType: 'user',
      objectId: id,
      summary: `${disabled ? 'Turned off' : 'Turned on'} the login of ${u.name}`,
    });
  })();
  return getUser(ctx, id);
}

/**
 * Changes a password. People change their own by giving the current one; an owner can set
 * anyone's. Every other session of that person is ended.
 */
export function changePassword(
  ctx: Ctx,
  id: string,
  input: { newPassword: string; currentPassword?: string },
): void {
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  if (row === undefined) throw notFound('User', id);
  const self = ctx.actor?.kind === 'user' && ctx.actor.id === id;
  if (self) {
    if (
      input.currentPassword === undefined ||
      !verifyPassword(input.currentPassword, row.password_hash)
    ) {
      throw new SamError('FORBIDDEN', 'The current password is not right');
    }
  } else {
    requireTeamManager(ctx);
  }
  const password = parseInput(passwordSchema, input.newPassword, 'password');
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(hashPassword(password), at, id);
    ctx.db
      .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(at, id);
    audit(ctx, {
      action: 'user.password_changed',
      objectType: 'user',
      objectId: id,
      summary: `Password changed for ${row.name}`,
    });
  })();
}

// ---- Sessions -------------------------------------------------------------------------------

const SESSION_DAYS = 14;
const MAX_FAILED = 10;
const LOCK_MINUTES = 15;

export interface Session {
  token: string;
  user: User;
  expiresAt: string;
}

/**
 * Signs in with an email and password and returns a session token (shown once; only its hash
 * is kept). With two-step sign-in on, `code` (from the authenticator app, or a recovery
 * code) is needed too. After 10 wrong passwords or codes in 15 minutes the login is locked
 * for a while.
 */
export function login(ctx: Ctx, email: string, password: string, code?: string): Session {
  const now = ctx.now();
  const address = email.trim().toLowerCase();
  if (tooManyTries(ctx, 'login.failed', address)) {
    throw new SamError(
      'RATE_LIMITED',
      `Too many wrong passwords or codes; try again in ${String(LOCK_MINUTES)} minutes`,
    );
  }
  const row = ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(address) as
    UserRow | undefined;
  // Always does the slow hash, so a wrong email takes as long as a wrong password.
  const ok = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (row === undefined || !ok || row.disabled_at !== null) {
    audit(ctx, {
      action: 'login.failed',
      objectType: 'login',
      objectId: address,
      summary: `Failed sign-in for ${address}`,
    });
    throw new SamError('UNAUTHORIZED', 'Wrong email or password');
  }
  if (row.two_step_on_at != null) {
    if (code === undefined || code.trim() === '') {
      throw new SamError('UNAUTHORIZED', 'Enter the 6-digit code from your authenticator app', {
        details: { needsCode: true },
      });
    }
    if (!checkSecondFactor(ctx, row.id, code)) {
      audit(ctx, {
        action: 'login.failed',
        objectType: 'login',
        objectId: address,
        summary: `Wrong sign-in code for ${address}`,
      });
      throw new SamError('UNAUTHORIZED', 'That code is not right. Try the newest one in your app.');
    }
  }
  const token = randomToken(32);
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86_400_000).toISOString();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(ctx.newId(), row.id, sha256(token), at, expiresAt);
    ctx.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(at, row.id);
    audit(
      { ...ctx, actor: { kind: 'user', id: row.id, name: row.name } },
      {
        action: 'login.succeeded',
        objectType: 'user',
        objectId: row.id,
        summary: `${row.name} signed in`,
      },
    );
  })();
  return { token, user: getUser(ctx, row.id), expiresAt };
}

const DUMMY_HASH = hashPassword(randomToken(16));

/** True after 10 failures of `action` for `objectId` in the last 15 minutes. */
export function tooManyTries(ctx: Ctx, action: string, objectId: string): boolean {
  const since = new Date(ctx.now().getTime() - LOCK_MINUTES * 60_000).toISOString();
  const failed = (
    ctx.db
      .prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND object_id = ? AND at >= ?')
      .get(action, objectId, since) as { n: number }
  ).n;
  return failed >= MAX_FAILED;
}

/** Recovery codes are typed in any case, with or without the dash. */
export const normalizeRecoveryCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Checks a second-step code: the current one from the authenticator app (each code works
 * once) or one of the recovery codes (each is used up). True when it was right.
 */
export function checkSecondFactor(ctx: Ctx, userId: string, code: string): boolean {
  const row = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (row?.two_step_secret == null) return false;
  const step = matchTotp(row.two_step_secret, code, ctx.now(), row.two_step_used_step ?? null);
  if (step !== null) {
    ctx.db.prepare('UPDATE users SET two_step_used_step = ? WHERE id = ?').run(step, userId);
    return true;
  }
  const hashes = JSON.parse(row.two_step_recovery ?? '[]') as string[];
  const hash = sha256(normalizeRecoveryCode(code));
  if (!hashes.includes(hash)) return false;
  ctx.db
    .prepare('UPDATE users SET two_step_recovery = ? WHERE id = ?')
    .run(JSON.stringify(hashes.filter((h) => h !== hash)), userId);
  return true;
}

/** The signed-in user for a session token, or UNAUTHORIZED. */
export function authenticateSession(ctx: Ctx, token: string | undefined): User {
  if (token === undefined || token === '') throw new SamError('UNAUTHORIZED', 'Please sign in');
  const row = ctx.db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.disabled_at IS NULL`,
    )
    .get(sha256(token), ctx.now().toISOString()) as UserRow | undefined;
  if (row === undefined)
    throw new SamError('UNAUTHORIZED', 'Your sign-in has ended; please sign in again');
  return fromRow(row);
}

export function logout(ctx: Ctx, token: string): void {
  ctx.db
    .prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .run(timestamp(ctx), sha256(token));
}

/** The actor for a user, to put on ctx so their changes are credited to them. */
export function actorFor(user: User): Actor {
  return { kind: 'user', id: user.id, name: user.name };
}

/** Throws FORBIDDEN unless the user's role allows it. */
export function requirePermission(user: User, permission: Permission): void {
  if (!can(user.role, permission)) {
    throw new SamError(
      'FORBIDDEN',
      `${user.name} (${user.role}) is not allowed to ${permission.replace('_', ' ')}`,
    );
  }
}

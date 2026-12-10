import { randomBytes } from 'node:crypto';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { sha256 } from '../security/secrets.js';
import { base32Encode, matchTotp, newTotpSecret, otpauthUri } from '../security/totp.js';
import { audit } from './audit.js';
import {
  checkSecondFactor,
  getUser,
  normalizeRecoveryCode,
  requireTeamManager,
  tooManyTries,
  verifyPassword,
  type User,
} from './users.js';

/**
 * Two-step sign-in (like Google's 2-Step Verification): after the password, a 6-digit code
 * from an authenticator app on the person's phone. Ten one-time recovery codes get them in
 * if the phone is lost; an owner can also reset it for someone who is locked out, and can
 * ask everyone on the team to use it.
 */
export interface TwoStepStatus {
  on: boolean;
  /** Setting up has started but no code has confirmed it yet. */
  settingUp: boolean;
  recoveryCodesLeft: number;
  requiredForEveryone: boolean;
}

interface TwoStepRow {
  name: string;
  email: string;
  password_hash: string;
  two_step_secret: string | null;
  two_step_on_at: string | null;
  two_step_recovery: string | null;
}

const REQUIRED_KEY = 'two_step_required';
const FAILED = 'two_step.failed';

function rowOf(ctx: Ctx, userId: string): TwoStepRow {
  getUser(ctx, userId);
  return ctx.db
    .prepare(
      `SELECT name, email, password_hash, two_step_secret, two_step_on_at, two_step_recovery
       FROM users WHERE id = ?`,
    )
    .get(userId) as TwoStepRow;
}

/** People set up and turn off two-step sign-in only for themselves. */
function requireSelf(ctx: Ctx, userId: string): TwoStepRow {
  const row = rowOf(ctx, userId);
  if (ctx.actor?.kind !== 'user' || ctx.actor.id !== userId) {
    throw new SamError('FORBIDDEN', 'People set up two-step sign-in for themselves');
  }
  if (tooManyTries(ctx, FAILED, userId)) {
    throw new SamError('RATE_LIMITED', 'Too many wrong codes; try again in 15 minutes');
  }
  return row;
}

function clear(ctx: Ctx, userId: string): void {
  ctx.db
    .prepare(
      `UPDATE users SET two_step_secret = NULL, two_step_on_at = NULL, two_step_used_step = NULL,
         two_step_recovery = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(timestamp(ctx), userId);
}

function wrong(ctx: Ctx, userId: string, message: string): SamError {
  audit(ctx, { action: FAILED, objectType: 'user', objectId: userId, summary: message });
  return new SamError('VALIDATION', message);
}

export function twoStepRequired(ctx: Ctx): boolean {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(REQUIRED_KEY) as
    { value: string } | undefined;
  return row?.value === 'on';
}

/** True when the business asks everyone to use two-step sign-in and this person hasn't yet. */
export function twoStepSetupNeeded(ctx: Ctx, user: User): boolean {
  return !user.twoStepOn && twoStepRequired(ctx);
}

export function twoStepStatus(ctx: Ctx, userId: string): TwoStepStatus {
  const row = rowOf(ctx, userId);
  return {
    on: row.two_step_on_at !== null,
    settingUp: row.two_step_on_at === null && row.two_step_secret !== null,
    recoveryCodesLeft: (JSON.parse(row.two_step_recovery ?? '[]') as string[]).length,
    requiredForEveryone: twoStepRequired(ctx),
  };
}

/**
 * Starts setting up: a new secret to add to the authenticator app, as the key to type in and
 * the otpauth:// address. Nothing changes at sign-in until a code confirms it.
 */
export function startTwoStep(ctx: Ctx, userId: string): { secret: string; uri: string } {
  const row = requireSelf(ctx, userId);
  if (row.two_step_on_at !== null) {
    throw new SamError('CONFLICT', 'Two-step sign-in is already on. Turn it off first.');
  }
  const secret = newTotpSecret();
  ctx.db
    .prepare(
      'UPDATE users SET two_step_secret = ?, two_step_used_step = NULL, two_step_recovery = NULL WHERE id = ?',
    )
    .run(secret, userId);
  return { secret, uri: otpauthUri('SAM', row.email, secret) };
}

/** Turns it on once a code from the app is right. Returns 10 recovery codes, shown once. */
export function confirmTwoStep(
  ctx: Ctx,
  userId: string,
  code: string,
): { recoveryCodes: string[] } {
  const row = requireSelf(ctx, userId);
  if (row.two_step_secret === null || row.two_step_on_at !== null) {
    throw new SamError('CONFLICT', 'Start setting up two-step sign-in first');
  }
  const step = matchTotp(row.two_step_secret, code, ctx.now());
  if (step === null) {
    throw wrong(ctx, userId, 'That code is not right. Check the time on your phone and try again.');
  }
  const recoveryCodes = Array.from({ length: 10 }, () => {
    const c = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
    return `${c.slice(0, 5)}-${c.slice(5)}`;
  });
  const hashes = recoveryCodes.map((c) => sha256(normalizeRecoveryCode(c)));
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE users SET two_step_on_at = ?, two_step_used_step = ?, two_step_recovery = ?,
           updated_at = ? WHERE id = ?`,
      )
      .run(timestamp(ctx), step, JSON.stringify(hashes), timestamp(ctx), userId);
    audit(ctx, {
      action: 'user.two_step_on',
      objectType: 'user',
      objectId: userId,
      summary: `${row.name} turned on two-step sign-in`,
    });
  })();
  return { recoveryCodes };
}

/** Turns it off; needs a current code (or recovery code) or the password. */
export function turnOffTwoStep(
  ctx: Ctx,
  userId: string,
  proof: { code?: string; password?: string },
): TwoStepStatus {
  const row = requireSelf(ctx, userId);
  if (row.two_step_on_at !== null) {
    const ok =
      (proof.code !== undefined && checkSecondFactor(ctx, userId, proof.code)) ||
      (proof.password !== undefined && verifyPassword(proof.password, row.password_hash));
    if (!ok) throw wrong(ctx, userId, 'That code or password is not right');
  }
  ctx.db.transaction(() => {
    clear(ctx, userId);
    audit(ctx, {
      action: 'user.two_step_off',
      objectType: 'user',
      objectId: userId,
      summary: `${row.name} turned off two-step sign-in`,
    });
  })();
  return twoStepStatus(ctx, userId);
}

/** For someone who lost their phone and recovery codes: an owner turns it off for them. */
export function resetTwoStep(ctx: Ctx, userId: string): User {
  requireTeamManager(ctx);
  const user = getUser(ctx, userId);
  ctx.db.transaction(() => {
    clear(ctx, userId);
    audit(ctx, {
      action: 'user.two_step_reset',
      objectType: 'user',
      objectId: userId,
      summary: `Reset two-step sign-in for ${user.name}; they sign in with their password and set it up again`,
    });
  })();
  return getUser(ctx, userId);
}

/** Asks everyone on the team to use two-step sign-in (owner only; the owner must use it first). */
export function setTwoStepRequired(ctx: Ctx, required: boolean): boolean {
  requireTeamManager(ctx);
  const me =
    ctx.actor?.kind === 'user' && ctx.actor.id !== null ? getUser(ctx, ctx.actor.id) : null;
  if (required && me !== null && !me.twoStepOn) {
    throw new SamError('CONFLICT', 'Turn on two-step sign-in for yourself first');
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(REQUIRED_KEY, required ? 'on' : 'off');
    audit(ctx, {
      action: 'settings.two_step_required',
      summary: required
        ? 'Everyone on the team must now use two-step sign-in'
        : 'Two-step sign-in is now up to each person',
    });
  })();
  return required;
}

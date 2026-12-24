import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { audit } from '../team/audit.js';
import {
  checkSecondFactor,
  findUserByEmail,
  getUser,
  requireTeamManager,
  startSession,
  tooManyTries,
  type Session,
} from '../team/users.js';
import type { Provider } from './idToken.js';
import {
  endSignedIn,
  ownApps,
  PROVIDER_NAMES,
  startOwnFlow,
  takeSignedIn,
  type OwnSignInStart,
} from './ownAccounts.js';

/**
 * Signing in to SAM with Google or Microsoft: only for someone who already has a login here,
 * with that very email address, and whom an owner allowed it. It never makes a login. The
 * password keeps working, and two-step sign-in still asks for its code.
 */
export interface OwnSignInRow {
  userId: string;
  provider: Provider;
  /** They signed in once, which tied it to that one account. */
  used: boolean;
}

/** Companies whose app is set up well enough to let people in with. */
const ready = (ctx: Ctx): Provider[] =>
  ownApps(ctx)
    // With any Microsoft directory allowed, someone could make one of their own.
    .filter((a) => a.clientId !== null && (a.provider === 'google' || a.tenant !== null))
    .map((a) => a.provider);

export function ownSignIns(ctx: Ctx): { ready: Provider[]; allowed: OwnSignInRow[] } {
  requireTeamManager(ctx);
  const rows = ctx.db
    .prepare('SELECT user_id, provider, subject FROM own_sign_ins ORDER BY created_at')
    .all() as { user_id: string; provider: Provider; subject: string | null }[];
  return {
    ready: ready(ctx),
    allowed: rows.map((r) => ({
      userId: r.user_id,
      provider: r.provider,
      used: r.subject !== null,
    })),
  };
}

/** Allows it, or stops it; stopping also forgets which account it was. */
export function allowOwnSignIn(
  ctx: Ctx,
  userId: string,
  provider: Provider,
  on: boolean,
): ReturnType<typeof ownSignIns> {
  requireTeamManager(ctx);
  const user = getUser(ctx, userId);
  if (on && !ready(ctx).includes(provider)) {
    throw new SamError(
      'CONFLICT',
      provider === 'microsoft'
        ? 'Enter your own Microsoft app first, with your company’s Directory (tenant) ID, in Settings > Google and Microsoft'
        : 'Enter your own Google app first, in Settings > Google and Microsoft',
    );
  }
  if (on) {
    ctx.db
      .prepare(
        'INSERT OR IGNORE INTO own_sign_ins (user_id, provider, created_at) VALUES (?, ?, ?)',
      )
      .run(userId, provider, timestamp(ctx));
  } else {
    ctx.db
      .prepare('DELETE FROM own_sign_ins WHERE user_id = ? AND provider = ?')
      .run(userId, provider);
  }
  audit(ctx, {
    action: on ? 'own_sign_in.allowed' : 'own_sign_in.stopped',
    objectType: 'user',
    objectId: userId,
    summary: `${user.name} may ${on ? '' : 'not '}sign in with ${PROVIDER_NAMES[provider]}${on ? '' : ' any more'}`,
  });
  return ownSignIns(ctx);
}

/** The buttons the sign-in screen shows. */
export const ownLoginWays = (ctx: Ctx): Provider[] =>
  ready(ctx).filter(
    (p) =>
      ctx.db.prepare('SELECT 1 FROM own_sign_ins WHERE provider = ? LIMIT 1').get(p) !== undefined,
  );

export function startOwnLogin(ctx: Ctx, provider: unknown, origin: string): OwnSignInStart {
  if (!ownLoginWays(ctx).includes(provider as Provider)) {
    throw new SamError('FORBIDDEN', 'Nobody may sign in that way here. Use your password.');
  }
  return startOwnFlow(ctx, { provider, origin, uses: null });
}

const NOT_LET_IN =
  'That account may not sign in here. Use your password, or ask an owner to allow it.';

/** Lets them in once the provider vouched for them; null while that is not done yet. */
export function finishOwnLogin(
  ctx: Ctx,
  ticket: string,
  code?: string,
): Session | { needsCode: true } | null {
  const done = takeSignedIn(ctx, ticket);
  if (done === null) return null;
  const { provider, person } = done;
  const address = person.email.toLowerCase();
  const refuse = (message: string, end = true): never => {
    if (end) endSignedIn(ctx, ticket);
    audit(ctx, {
      action: 'login.failed',
      objectType: 'login',
      objectId: address,
      summary: `Failed sign-in with ${PROVIDER_NAMES[provider]} for ${address}`,
    });
    throw new SamError('UNAUTHORIZED', message);
  };
  if (tooManyTries(ctx, 'login.failed', address)) {
    endSignedIn(ctx, ticket);
    throw new SamError('RATE_LIMITED', 'Too many tries; try again in 15 minutes');
  }
  const user = person.verified ? findUserByEmail(ctx, address) : null;
  if (user?.disabledAt !== null || !ownLoginWays(ctx).includes(provider)) return refuse(NOT_LET_IN);
  if (provider === 'microsoft' && person.company === null) return refuse(NOT_LET_IN);
  const allowed = ctx.db
    .prepare('SELECT subject FROM own_sign_ins WHERE user_id = ? AND provider = ?')
    .get(user.id, provider) as { subject: string | null } | undefined;
  if (allowed === undefined) return refuse(NOT_LET_IN);
  if (allowed.subject !== null && allowed.subject !== person.subject) {
    return refuse(
      'This is not the account that signed in before. An owner can stop it and allow it again.',
    );
  }
  if (user.twoStepOn) {
    if (code === undefined || code.trim() === '') return { needsCode: true };
    if (!checkSecondFactor(ctx, user.id, code)) {
      return refuse('That code is not right. Try the newest one in your app.', false);
    }
  }
  endSignedIn(ctx, ticket);
  ctx.db
    .prepare('UPDATE own_sign_ins SET subject = ? WHERE user_id = ? AND provider = ?')
    .run(person.subject, user.id, provider);
  return startSession(ctx, user.id, `signed in with ${PROVIDER_NAMES[provider]}`);
}

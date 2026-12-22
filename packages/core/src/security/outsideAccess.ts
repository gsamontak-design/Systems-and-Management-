import { hostname } from 'node:os';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { audit } from '../team/audit.js';
import {
  authenticateSession,
  can,
  findUserByEmail,
  login,
  logout,
  requireTeamManager,
  type Session,
  type User,
} from '../team/users.js';
import { sha256 } from './secrets.js';

/**
 * The ways into SAM from outside this computer. All are closed until the owner opens one, and
 * while they are closed nothing listens beyond this computer and nothing is asked of the relay.
 *
 * What could go wrong, and what stops it:
 *   a stolen phone        its PIN is checked here, five wrong ones cut it off for good, it keeps
 *                         nothing it showed, and it can be cut off from here at once (phones.ts)
 *   guessed codes         a pairing code has 100 random bits, works once and for ten minutes;
 *                         sign-in from outside needs two-step and allows few tries per address
 *   a curious relay       phones and this computer agree on a key the relay never sees; what is
 *                         sent twice or changed on the way is refused
 *   another website       only the exact address counts, the browser must say it is SAM's own
 *                         page, and the cookie is never sent along by another site
 *   an old session        ends after half a day unused, when its door closes, and works only
 *                         through the door it came in by
 *   a removed teammate    who someone is and what they may do is looked up at every request
 */
export const DOORS = ['network', 'elsewhere', 'phones', 'ai'] as const;
export type DoorName = (typeof DOORS)[number];
/** The two that show SAM's ordinary screens. */
export type ScreenDoor = Extract<DoorName, 'network' | 'elsewhere'>;

export interface Door {
  door: DoorName;
  open: boolean;
  /** The network card it listens on ("network"). */
  card: string | null;
  /** The https address the owner set up ("elsewhere"), as the browser shows it. */
  address: string | null;
  /** Whether online AI apps may also ask for changes ("ai"). Each still waits for approval. */
  changes: boolean;
  changedAt: string | null;
}

/** The https address without a path, e.g. "https://sam.example.ts.net". */
const addressSchema = z
  .string()
  .trim()
  .transform((v, issue) => {
    let url: URL | null = null;
    try {
      url = new URL(v.includes('://') ? v : `https://${v}`);
    } catch {
      // Said below.
    }
    if (
      url?.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      !/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(url.hostname) ||
      url.hostname.endsWith('.localhost')
    ) {
      issue.addIssue({
        code: 'custom',
        message: 'type the whole address, such as https://sam.example.com',
      });
      return z.NEVER;
    }
    return url.origin;
  });

const settingsSchema = z
  .object({
    card: z.string().min(1).max(64).optional(),
    address: addressSchema.optional(),
    changes: z.boolean().optional(),
  })
  .strict();
export type DoorSettings = z.input<typeof settingsSchema>;

interface DoorRow {
  door: DoorName;
  open: number;
  settings: string;
  changed_at: string;
}

function fromRow(door: DoorName, r: DoorRow | undefined): Door {
  const s = JSON.parse(r?.settings ?? '{}') as {
    card?: string;
    address?: string;
    changes?: boolean;
    computer?: string;
  };
  return {
    door,
    // A copy of the data on another computer must not open that computer's network by itself.
    open: r?.open === 1 && (door !== 'network' || s.computer === hostname()),
    card: s.card ?? null,
    address: s.address ?? null,
    changes: s.changes === true,
    changedAt: r?.changed_at ?? null,
  };
}

export function getDoor(ctx: Ctx, door: DoorName): Door {
  return fromRow(
    door,
    ctx.db.prepare('SELECT * FROM outside_doors WHERE door = ?').get(door) as DoorRow | undefined,
  );
}

export const listDoors = (ctx: Ctx): Door[] => DOORS.map((d) => getDoor(ctx, d));

const WORDS: Record<DoorName, string> = {
  network: 'other computers on the same network',
  elsewhere: 'other computers from elsewhere',
  phones: 'phones',
  ai: 'online AI apps',
};

function save(ctx: Ctx, door: DoorName, open: boolean, settings: object): void {
  ctx.db
    .prepare(
      `INSERT INTO outside_doors (door, open, settings, changed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(door) DO UPDATE SET open = excluded.open, settings = excluded.settings,
         changed_at = excluded.changed_at`,
    )
    .run(door, open ? 1 : 0, JSON.stringify(settings), timestamp(ctx));
}

/** Opens one way in, or changes how it is open. Only the owner can. */
export function openDoor(ctx: Ctx, door: DoorName, input: DoorSettings = {}): Door {
  requireTeamManager(ctx);
  const s = parseInput(settingsSchema, input, 'settings');
  if (door === 'network' && s.card === undefined) {
    throw new SamError('VALIDATION', 'Choose which network to use');
  }
  if (door === 'elsewhere' && s.address === undefined) {
    throw new SamError('VALIDATION', 'Type the address you set up');
  }
  ctx.db.transaction(() => {
    // Whoever came in by the old address or network signs in again.
    if (door === 'network' || door === 'elsewhere') endSessionsOf(ctx, door);
    save(ctx, door, true, { ...s, ...(door === 'network' ? { computer: hostname() } : {}) });
    audit(ctx, {
      action: 'outside.opened',
      objectType: 'outside_door',
      objectId: door,
      summary: `Let in ${WORDS[door]}${s.address === undefined ? '' : ` at ${s.address}`}${s.changes === true ? ', who may ask for changes' : ''}`,
    });
  })();
  return getDoor(ctx, door);
}

/** Closes one way in. Sign-ins that came through it end at once. */
export function closeDoor(ctx: Ctx, door: DoorName): Door {
  requireTeamManager(ctx);
  const was = getDoor(ctx, door);
  ctx.db.transaction(() => {
    if (door === 'network' || door === 'elsewhere') endSessionsOf(ctx, door);
    const { card, address, changes } = was;
    save(ctx, door, false, {
      ...(card === null ? {} : { card }),
      ...(address === null ? {} : { address }),
      changes,
    });
    audit(ctx, {
      action: 'outside.closed',
      objectType: 'outside_door',
      objectId: door,
      summary: `Stopped letting in ${WORDS[door]}`,
    });
  })();
  return getDoor(ctx, door);
}

// ---- Which door a request came in by --------------------------------------------------------

/** What a request says about itself; only `overNetwork` is known for certain. */
export interface Arrival {
  /** It came in on the encrypted listener for the network, not on this computer's own. */
  overNetwork: boolean;
  host: string | undefined;
  /** X-Forwarded-Proto, which the program in front of SAM adds. */
  forwardedProto: string | undefined;
  /** Whether any header says that a program in front of SAM passed it on. */
  forwarded: boolean;
}

/**
 * How a request got here: "here" for this computer itself, the door for the screens, or null
 * when it is not let in. `local` is whether the host names this computer, `networkHosts` the
 * names it goes by on the network.
 */
export function doorOf(
  ctx: Ctx,
  a: Arrival,
  local: boolean,
  networkHosts: readonly string[],
): 'here' | ScreenDoor | null {
  const host = a.host?.toLowerCase() ?? '';
  if (a.overNetwork) {
    return getDoor(ctx, 'network').open && networkHosts.includes(host) ? 'network' : null;
  }
  const elsewhere = getDoor(ctx, 'elsewhere');
  // Through the owner's tunnel a stranger could still claim to be this computer.
  if (local) return elsewhere.open && a.forwarded ? null : 'here';
  return elsewhere.open &&
    elsewhere.address !== null &&
    host === new URL(elsewhere.address).host &&
    a.forwardedProto === 'https'
    ? 'elsewhere'
    : null;
}

// ---- Signing in from outside ----------------------------------------------------------------

/** Unused this long, a sign-in from outside ends. */
const IDLE_MS = 12 * 3_600_000;
/** Fewer than the ten that lock the person's own sign-in, so one stranger can't lock them out. */
const MAX_TRIES = 5;
const TRIES_MS = 15 * 60_000;

const NOT_LET_IN =
  'That did not work. Check your email and password. From another computer you also need two-step sign-in, which you turn on at SAM’s own computer.';

/** Signs in through a door: like login, but only for people with two-step sign-in. */
export function loginFromOutside(
  ctx: Ctx,
  from: { door: ScreenDoor; address: string; browser: string },
  input: { email: string; password: string; code?: string },
): Session {
  const since = new Date(ctx.now().getTime() - TRIES_MS).toISOString();
  const tries = ctx.db
    .prepare(
      "SELECT COUNT(*) FROM audit_log WHERE action = 'outside.login_failed' AND object_id = ? AND at >= ?",
    )
    .pluck()
    .get(from.address, since) as number;
  if (tries >= MAX_TRIES) {
    throw new SamError('RATE_LIMITED', 'Too many tries from there; try again in 15 minutes');
  }
  const failed = () => {
    audit(ctx, {
      action: 'outside.login_failed',
      objectType: 'login',
      objectId: from.address,
      summary: `Failed sign-in from ${from.address}`,
    });
  };
  let session: Session;
  try {
    session = login(ctx, input.email, input.password, input.code);
  } catch (error) {
    // Asking for the code is not a failure: the password was right.
    if (error instanceof SamError && error.details?.needsCode === true) throw error;
    failed();
    if (error instanceof SamError && error.code === 'UNAUTHORIZED') {
      const known = findUserByEmail(ctx, input.email)?.twoStepOn === true;
      throw new SamError('UNAUTHORIZED', known && input.code ? error.message : NOT_LET_IN);
    }
    throw error;
  }
  if (!session.user.twoStepOn) {
    logout(ctx, session.token);
    failed();
    throw new SamError('UNAUTHORIZED', NOT_LET_IN);
  }
  ctx.db
    .prepare(
      `INSERT INTO outside_sessions (session_id, door, address, browser, last_seen_at)
       SELECT id, ?, ?, ?, ? FROM sessions WHERE token_hash = ?`,
    )
    .run(
      from.door,
      from.address.slice(0, 100),
      from.browser.slice(0, 300),
      timestamp(ctx),
      sha256(session.token),
    );
  audit(ctx, {
    action: 'outside.signed_in',
    objectType: 'user',
    objectId: session.user.id,
    summary: `${session.user.name} signed in from ${from.address}`,
  });
  return session;
}

/** The signed-in user, when the session came in by this very door and was used lately. */
export function authenticateAt(
  ctx: Ctx,
  token: string | undefined,
  door: 'here' | ScreenDoor,
): User {
  const user = authenticateSession(ctx, token);
  const row = ctx.db
    .prepare(
      `SELECT o.session_id, o.door, o.last_seen_at FROM outside_sessions o
       JOIN sessions s ON s.id = o.session_id WHERE s.token_hash = ?`,
    )
    .get(sha256(token ?? '')) as
    { session_id: string; door: ScreenDoor; last_seen_at: string } | undefined;
  if (door === 'here' && row === undefined) return user;
  const now = ctx.now().getTime();
  if (row?.door !== door || now - Date.parse(row.last_seen_at) > IDLE_MS || !user.twoStepOn) {
    throw new SamError('UNAUTHORIZED', 'Your sign-in has ended; please sign in again');
  }
  if (now - Date.parse(row.last_seen_at) > 60_000) {
    ctx.db
      .prepare('UPDATE outside_sessions SET last_seen_at = ? WHERE session_id = ?')
      .run(timestamp(ctx), row.session_id);
  }
  return user;
}

export interface OutsideSession {
  id: string;
  userId: string;
  userName: string;
  door: ScreenDoor;
  address: string;
  browser: string;
  signedInAt: string;
  lastSeenAt: string;
}

/** Who is signed in from another computer now: a person's own, or for the owner everyone's. */
export function listOutsideSessions(ctx: Ctx, user: User): OutsideSession[] {
  return ctx.db
    .prepare(
      `SELECT o.session_id AS id, s.user_id AS userId, u.name AS userName, o.door, o.address,
           o.browser, s.created_at AS signedInAt, o.last_seen_at AS lastSeenAt
         FROM outside_sessions o JOIN sessions s ON s.id = o.session_id
           JOIN users u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ? AND o.last_seen_at > ?
           AND (? = 1 OR s.user_id = ?)
         ORDER BY o.last_seen_at DESC, o.session_id`,
    )
    .all(
      timestamp(ctx),
      new Date(ctx.now().getTime() - IDLE_MS).toISOString(),
      can(user, 'manage_team') ? 1 : 0,
      user.id,
    ) as OutsideSession[];
}

/** Ends one sign-in from another computer at once. */
export function endOutsideSession(ctx: Ctx, user: User, id: string): void {
  const s = listOutsideSessions(ctx, user).find((x) => x.id === id);
  if (s === undefined) throw notFound('Sign-in', id);
  ctx.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(timestamp(ctx), id);
  audit(ctx, {
    action: 'outside.session_ended',
    objectType: 'user',
    objectId: s.userId,
    summary: `Ended the sign-in of ${s.userName} from ${s.address}`,
  });
}

function endSessionsOf(ctx: Ctx, door: ScreenDoor): void {
  ctx.db
    .prepare(
      `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL
         AND id IN (SELECT session_id FROM outside_sessions WHERE door = ?)`,
    )
    .run(timestamp(ctx), door);
}

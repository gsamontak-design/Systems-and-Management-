import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { readSecret } from '../security/secretBox.js';
import { getSettings, type Settings } from '../settings/settings.js';
import { listUsers } from '../team/users.js';

/**
 * The mailboxes the business connected: one for each person or brand. The first one keeps the
 * id "main" and works as it always has (it sends from the address in Settings); each other one
 * sends from its own address. The sign-ins are secrets, written by the app
 * (server/src/connections.ts); here is what may be known about them.
 */
export const MAIN_MAILBOX = 'main';

/** Where the sign-in of a mailbox is kept (see security/secretBox.ts). */
export const mailboxKey = (id: string) =>
  id === MAIN_MAILBOX ? 'mailbox_account' : `mailbox_account:${id}`;

const KEYS = "key = 'mailbox_account' OR key LIKE 'mailbox_account:%'";

export interface MailboxInfo {
  id: string;
  name: string;
  /** Null when its password has to be entered again. */
  email: string | null;
  /** The Google or Microsoft account it signs in with, or null with a password. */
  accountId: string | null;
  /** Whose email it sends, or null for one of the business or a brand. */
  userId: string | null;
  fromName: string | null;
  isDefault: boolean;
  /** Email with contacts is saved from this moment on, or null while that is off. */
  saveFrom: string | null;
  /** When saving was turned on. */
  savingSince: string | null;
}

interface MailboxRow {
  id: string;
  name: string;
  user_id: string | null;
  from_name: string | null;
  is_default: number;
  save_from: string | null;
  saving_since: string | null;
}

/** Whether any mailbox is connected. */
export function hasMailbox(ctx: Ctx): boolean {
  return ctx.db.prepare(`SELECT 1 FROM workspace_meta WHERE ${KEYS}`).get() !== undefined;
}

/** Every connected mailbox, the first one on top. Exactly one is the default. */
export function listMailboxes(ctx: Ctx): MailboxInfo[] {
  const rows = new Map(
    (ctx.db.prepare('SELECT * FROM mailboxes').all() as MailboxRow[]).map((r) => [r.id, r]),
  );
  const keys = ctx.db
    .prepare(`SELECT key FROM workspace_meta WHERE ${KEYS} ORDER BY key`)
    .pluck()
    .all() as string[];
  const all = keys.map((key): MailboxInfo => {
    const id = key === 'mailbox_account' ? MAIN_MAILBOX : key.slice('mailbox_account:'.length);
    const secret = readSecret(ctx, key);
    const row = rows.get(id);
    const saved =
      secret === null
        ? null
        : (JSON.parse(secret) as { smtp?: { user?: string }; ownAccount?: string; from?: string });
    return {
      id,
      name: row?.name ?? 'Main mailbox',
      email: saved?.from ?? saved?.smtp?.user ?? null,
      accountId: saved?.ownAccount ?? null,
      userId: row?.user_id ?? null,
      fromName: row?.from_name ?? null,
      isDefault: row?.is_default === 1,
      saveFrom: row?.save_from ?? null,
      savingSince: row?.saving_since ?? null,
    };
  });
  if (!all.some((m) => m.isDefault) && all[0] !== undefined) all[0].isDefault = true;
  return all;
}

export function getMailbox(ctx: Ctx, id: string): MailboxInfo {
  const found = listMailboxes(ctx).find((m) => m.id === id);
  if (found === undefined) throw new SamError('NOT_FOUND', 'That mailbox is not connected');
  return found;
}

const DAY_MS = 86_400_000;

const aboutSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    userId: z.string().min(1).nullable(),
    fromName: z.string().trim().max(100).nullable(),
    isDefault: z.literal(true),
    /** Save email with contacts, and how many past days to read first; null turns it off. */
    save: z
      .object({ days: z.number().int().min(0).max(365) })
      .strict()
      .nullable(),
  })
  .partial()
  .strict();
export type MailboxAbout = z.input<typeof aboutSchema>;

/** Changes what a mailbox is called, whom it is for, and whether its email is saved. */
export function updateMailbox(ctx: Ctx, id: string, input: MailboxAbout): MailboxInfo {
  const v = parseInput(aboutSchema, input, 'mailbox');
  return ctx.db.transaction(() => {
    const now = getMailbox(ctx, id);
    const userId = v.userId === undefined ? now.userId : v.userId;
    if (userId !== null) {
      const user = listUsers(ctx).find((u) => u.id === userId && u.disabledAt === null);
      if (user === undefined) throw new SamError('NOT_FOUND', 'That person is not on the team');
      const other = listMailboxes(ctx).find((m) => m.userId === userId && m.id !== id);
      if (other !== undefined) {
        throw new SamError('CONFLICT', `${user.name} already sends from “${other.name}”`);
      }
    }
    const saving =
      v.save === undefined
        ? { from: now.saveFrom, since: now.savingSince }
        : v.save === null
          ? { from: null, since: null }
          : {
              from: new Date(ctx.now().getTime() - v.save.days * DAY_MS).toISOString(),
              since: now.savingSince ?? timestamp(ctx),
            };
    const isDefault = v.isDefault ?? now.isDefault;
    if (isDefault) ctx.db.prepare('UPDATE mailboxes SET is_default = 0').run();
    ctx.db
      .prepare(
        `INSERT INTO mailboxes (id, name, user_id, from_name, is_default, save_from, saving_since, created_at)
         VALUES (@id, @name, @userId, @fromName, @isDefault, @from, @since, @at)
         ON CONFLICT(id) DO UPDATE SET name = @name, user_id = @userId, from_name = @fromName,
           is_default = @isDefault, save_from = @from, saving_since = @since`,
      )
      .run({
        id,
        name: v.name ?? now.name,
        userId,
        fromName: v.fromName === '' ? null : v.fromName === undefined ? now.fromName : v.fromName,
        isDefault: isDefault ? 1 : 0,
        ...saving,
        at: timestamp(ctx),
      });
    return getMailbox(ctx, id);
  })();
}

/** Forgets a mailbox and its sign-in. Email already saved stays. */
export function forgetMailbox(ctx: Ctx, id: string): void {
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(mailboxKey(id));
    ctx.db.prepare('DELETE FROM mailboxes WHERE id = ?').run(id);
  })();
}

/** Who an email should come from. */
export interface SendAs {
  /** The team member sending it: from their own mailbox when they have one. */
  userId?: string | undefined;
  /** Always under this person's name, even from a shared mailbox. */
  inTheirName?: boolean | undefined;
  /** The mailbox it must leave from (an answer goes out where the question came in). */
  mailboxId?: string | null | undefined;
}

export interface Sender {
  from: { name: string; address: string };
  replyTo?: string;
  /** Which mailbox delivers it; left out for the default one. */
  mailbox?: string;
}

const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

/**
 * The name and address an email leaves with. Without anything asked for, that is the default
 * mailbox: with just the first mailbox, exactly the name and address in Settings.
 */
export function senderFor(ctx: Ctx, settings: Settings, as: SendAs = {}): Sender {
  const boxes = listMailboxes(ctx).filter((m) => m.email !== null);
  const user = listUsers(ctx).find((u) => u.id === as.userId && u.disabledAt === null);
  const box =
    boxes.find((m) => m.id === as.mailboxId) ??
    // Undefined is never null, so a shared mailbox is nobody's own.
    boxes.find((m) => m.userId === user?.id) ??
    boxes.find((m) => m.isDefault);
  const theirs = user !== undefined && (as.inTheirName === true || box?.userId === user.id);
  const name = oneLine(
    as.inTheirName === true && theirs
      ? user.name
      : (box?.fromName ?? (theirs ? user.name : settings.fromName)),
  );
  const mailbox = box === undefined || box.isDefault ? {} : { mailbox: box.id };
  return box === undefined || box.id === MAIN_MAILBOX
    ? {
        from: { name, address: settings.fromEmail },
        ...(settings.replyTo === undefined ? {} : { replyTo: settings.replyTo }),
        ...mailbox,
      }
    : { from: { name, address: box.email ?? settings.fromEmail }, ...mailbox };
}

/** In whose name a run sends its emails, and who gets a copy. */
export function sequenceSender(
  ctx: Ctx,
  enrollmentId: string,
): { userId: string | null; cc: string[] } {
  const row = ctx.db
    .prepare('SELECT send_as, cc FROM enrollments WHERE id = ?')
    .get(enrollmentId) as { send_as: string | null; cc: string | null } | undefined;
  return {
    userId: row?.send_as ?? null,
    cc: JSON.parse(row?.cc ?? '[]') as string[],
  };
}

/** The addresses that are us: the business, its mailboxes and the team. */
export function ownAddresses(ctx: Ctx): Set<string> {
  return new Set(
    [
      getSettings(ctx)?.fromEmail,
      getSettings(ctx)?.replyTo,
      ...listMailboxes(ctx).map((m) => m.email),
      ...listUsers(ctx)
        .filter((u) => u.disabledAt === null)
        .map((u) => u.email),
    ].flatMap((a) => (a == null ? [] : (normalizeEmail(a) ?? []))),
  );
}

const NEVER = 'mail_never_save';

const neverSchema = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .max(254)
      .regex(/^([^\s@]+@|@?)[^\s@.]+(\.[^\s@.]+)+$/, 'must be an email address or a domain'),
  )
  .max(500);

/** Addresses and domains whose email is private and never saved. */
export function neverSaveList(ctx: Ctx): string[] {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(NEVER) as
    { value: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.value) as string[]);
}

export function saveNeverSaveList(ctx: Ctx, input: unknown): string[] {
  const list = [...new Set(parseInput(neverSchema, input, 'private addresses'))].sort();
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(NEVER, JSON.stringify(list));
  return list;
}

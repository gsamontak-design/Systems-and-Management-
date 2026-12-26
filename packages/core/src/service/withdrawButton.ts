import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { relayCan } from '../relay/relayCan.js';
import { getSettings } from '../settings/settings.js';
import type { User } from '../team/users.js';

/**
 * "Withdraw from contract here" for things consumers bought online (Directive (EU) 2023/2673).
 * The customer states it on a public page; SAM keeps it, sends the receipt, finds the sale and
 * gives the team a task. SAM never decides whether it is valid, and never pays money back.
 */
export const WITHDRAW_KINDS = ['booking', 'order', 'invoice'] as const;
export type WithdrawKind = (typeof WITHDRAW_KINDS)[number];
export const WITHDRAW_WORDS: Record<WithdrawKind, string> = {
  booking: 'Bookings',
  order: 'Orders from our online shop',
  invoice: 'Other things bought from us online',
};
/** The days a consumer has. Said as a fact to the team, never used to refuse. */
export const WITHDRAW_DAYS = 14;

export interface WithdrawSettings {
  kinds: WithdrawKind[];
  /** What the owner says is excluded, shown to customers. */
  excluded: string;
  readAt: string | null;
  readBy: string | null;
}
const KEY = 'withdraw_button';
const OFF: WithdrawSettings = { kinds: [], excluded: '', readAt: null, readBy: null };

export function withdrawSettings(ctx: Ctx): WithdrawSettings {
  const raw = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY);
  return typeof raw === 'string' ? (JSON.parse(raw) as WithdrawSettings) : OFF;
}

const settingsSchema = z
  .object({
    kinds: z.array(z.enum(WITHDRAW_KINDS)),
    excluded: z.string().trim().max(1000),
    /** The owner ticked that they read the note. */
    read: z.boolean(),
  })
  .strict();

/** Only the owner opens this page to the world, after reading what it is and is not. */
export function saveWithdrawSettings(ctx: Ctx, user: User, input: unknown): WithdrawSettings {
  if (user.role !== 'owner') {
    throw new SamError('FORBIDDEN', 'Only the owner can switch this button on or off');
  }
  const v = parseInput(settingsSchema, input, 'withdrawal button');
  const before = withdrawSettings(ctx);
  if (v.kinds.length > 0 && !v.read && before.readAt === null) {
    throw new SamError('VALIDATION', 'Please read the note first and tick that you did');
  }
  const next: WithdrawSettings = {
    kinds: WITHDRAW_KINDS.filter((k) => v.kinds.includes(k)),
    excluded: v.excluded,
    readAt: before.readAt ?? (v.read ? timestamp(ctx) : null),
    readBy: before.readBy ?? (v.read ? user.name : null),
  };
  ctx.db
    .prepare(
      `INSERT INTO workspace_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(KEY, JSON.stringify(next));
  return next;
}

/** Where customers withdraw; null while it is off or the relay can't show it yet. */
export function withdrawUrl(ctx: Ctx, kind?: WithdrawKind, reference?: string): string | null {
  const { kinds } = withdrawSettings(ctx);
  if (kinds.length === 0 || (kind !== undefined && !kinds.includes(kind))) return null;
  const base = getSettings(ctx)?.publicBaseUrl?.replace(/\/+$/, '');
  if (base === undefined || !relayCan(ctx, 'withdraw')) return null;
  return `${base}/withdraw${reference === undefined ? '' : `?ref=${encodeURIComponent(reference)}`}`;
}

/** What a customer calls a booking, as it stands in their confirmation. */
export const bookingReference = (b: { id: string }): string => `B-${b.id.slice(-8).toUpperCase()}`;

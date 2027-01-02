import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';

/**
 * The payment shield. SAM knows into which bank account each supplier is paid. A bill with
 * another account can't be paid before a person called the supplier on the number SAM knew
 * already, and wrote down who they spoke to: changed bank details are the commonest fraud.
 */
export interface PayeeAccount {
  id: string;
  payee: string;
  account: string;
  state: 'trusted' | 'waiting' | 'refused';
  /** The account paid into until now. */
  before: string | null;
  /** The number to call: the one from before, never one from the new bill. */
  callNumber: string | null;
  checkedBy: string | null;
  spokeTo: string | null;
  checkedAt: string | null;
  createdAt: string;
}

/** An account number as it is compared: letters and digits only. */
export const plainAccount = (text: string): string => text.replace(/[^a-z0-9]/gi, '').toUpperCase();

/** A phone number changed this short ago may have been changed by the same fraudster. */
const PHONE_DAYS = 60;

const SELECT = `SELECT a.id, a.payee, a.account, a.state, a.call_number AS callNumber,
    a.checked_by AS checkedBy, a.spoke_to AS spokeTo, a.checked_at AS checkedAt,
    a.created_at AS createdAt,
    (SELECT b.account FROM payee_accounts b WHERE b.who = a.who AND b.state = 'trusted'
       AND b.id <> a.id ORDER BY b.created_at DESC, b.rowid DESC LIMIT 1) AS before
  FROM payee_accounts a`;

const whoOf = (bill: { supplierId: string | null; payee: string }) =>
  bill.supplierId ?? `name:${bill.payee.trim().toLowerCase()}`;

/** The number known before this bill came. */
function numberToCall(ctx: Ctx, supplierId: string | null): string | null {
  if (supplierId === null) return null;
  const s = ctx.db
    .prepare('SELECT phone, phone_before, phone_changed_at FROM suppliers WHERE id = ?')
    .get(supplierId) as
    | { phone: string | null; phone_before: string | null; phone_changed_at: string | null }
    | undefined;
  const since = new Date(ctx.now().getTime() - PHONE_DAYS * 86_400_000).toISOString();
  return s === undefined
    ? null
    : s.phone_changed_at !== null && s.phone_changed_at > since
      ? s.phone_before
      : s.phone;
}

/** Notes the account on a bill: the first for a payee is the one we know, another must wait. */
export function noteAccount(
  ctx: Ctx,
  bill: { supplierId: string | null; payee: string; payTo: string | null },
): void {
  if (bill.payTo === null) return;
  const who = whoOf(bill);
  const known = ctx.db.prepare('SELECT 1 FROM payee_accounts WHERE who = ?').get(who);
  ctx.db
    .prepare(
      `INSERT INTO payee_accounts (id, who, payee, account, state, call_number, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (who, account) DO NOTHING`,
    )
    .run(
      ctx.newId(),
      who,
      bill.payee,
      plainAccount(bill.payTo),
      known === undefined ? 'trusted' : 'waiting',
      numberToCall(ctx, bill.supplierId),
      timestamp(ctx),
    );
}

/** What SAM knows about the account on a bill; null when the bill has none. */
export function accountOf(
  ctx: Ctx,
  bill: { supplierId: string | null; payee: string; payTo: string | null },
): PayeeAccount | null {
  if (bill.payTo === null) return null;
  return (
    (ctx.db
      .prepare(`${SELECT} WHERE a.who = ? AND a.account = ?`)
      .get(whoOf(bill), plainAccount(bill.payTo)) as PayeeAccount | undefined) ?? null
  );
}

/** Refuses to pay into an account that changed and that nobody has checked. */
export function assertSafeToPay(
  ctx: Ctx,
  bill: { supplierId: string | null; payee: string; payTo: string | null },
): void {
  const account = accountOf(ctx, bill);
  if (account === null || account.state === 'trusted') return;
  throw new SamError(
    'CONFLICT',
    account.state === 'refused'
      ? `Don’t pay this: ${account.checkedBy ?? 'somebody'} called ${bill.payee}, and this is not their account.`
      : `The bank account on this bill is not the one you paid ${bill.payee} on before. Call them on the number you already had, then write down who you spoke to.`,
  );
}

/** Every account that differs from the one known, those to check first. */
export const listAccountChecks = (ctx: Ctx): PayeeAccount[] =>
  ctx.db
    .prepare(
      `${SELECT} WHERE a.state <> 'trusted' OR a.checked_at IS NOT NULL
       ORDER BY a.state = 'waiting' DESC, a.created_at DESC, a.id LIMIT 200`,
    )
    .all() as PayeeAccount[];

const checkSchema = z
  .object({
    /** The supplier said that the new account is theirs. */
    right: z.boolean(),
    spokeTo: z.string().trim().min(2, 'write who you spoke to').max(200),
    /** The number that was called, when SAM knew none. */
    number: z.string().trim().min(5).max(50).optional(),
  })
  .strict();

/** Somebody called the supplier: their answer, with who checked and when. */
export function checkAccount(ctx: Ctx, user: User, id: string, input: unknown): PayeeAccount {
  const v = parseInput(checkSchema, input, 'check');
  const row = ctx.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as PayeeAccount | undefined;
  if (row === undefined) throw notFound('Bank account', id);
  if (row.state !== 'waiting') throw new SamError('CONFLICT', 'This account was checked already');
  const number = row.callNumber ?? v.number;
  if (number === undefined) {
    throw new SamError('VALIDATION', 'Write the number you called. Never use one from the bill.');
  }
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE payee_accounts SET state = ?, call_number = ?, checked_by = ?, spoke_to = ?,
           checked_at = ? WHERE id = ?`,
      )
      .run(v.right ? 'trusted' : 'refused', number, user.name, v.spokeTo, timestamp(ctx), id);
    audit(ctx, {
      action: 'payee_account.checked',
      objectType: 'payee_account',
      objectId: id,
      summary: `${user.name} called ${row.payee} on ${number} and spoke to ${v.spokeTo}: the new bank account is ${v.right ? 'right' : 'NOT theirs'}`,
      details: { account: row.account, before: row.before },
    });
  })();
  return ctx.db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as PayeeAccount;
}

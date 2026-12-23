import {
  getAsset,
  getCompany,
  getContact,
  getDeal,
  getInvoice,
  getProject,
  getQuote,
  getTask,
  getTicket,
  SamError,
  seenByNow,
  type Ctx,
  type User,
} from '@sam/core';
import type { Args } from './opkit.js';

const GET: Record<string, (ctx: Ctx, id: string) => object> = {
  updateContact: getContact,
  updateCompany: getCompany,
  updateDeal: getDeal,
  updateTask: getTask,
  updateTicket: getTicket,
  updateProject: getProject,
  updateAsset: getAsset,
  updateQuote: getQuote,
  updateInvoice: getInvoice,
};

/** Object keys in a fixed order, so the same value always reads the same. */
const plain = (v: unknown): string =>
  JSON.stringify(v ?? null, (_k, x: unknown) =>
    typeof x === 'object' && x !== null && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );

/** A record's own fields one by one, as "custom.<key>". */
const flat = (v: unknown): Args => {
  if (typeof v !== 'object' || v === null) return {};
  const { custom, ...rest } = v as Args;
  const own = typeof custom === 'object' && custom !== null ? Object.entries(custom) : [];
  return { ...rest, ...Object.fromEntries(own.map(([k, x]) => [`custom.${k}`, x])) };
};

/**
 * Two people changing one record: a form sends the values it was opened with as `was`, and
 * when somebody has changed one of those since, the later person is told instead of silently
 * undoing it. Without `was` nothing is checked, as before.
 */
export function assertNotOverwriting(ctx: Ctx, user: User, name: string, args: Args): void {
  const { was, id } = args;
  const get = Object.hasOwn(GET, name) ? GET[name] : undefined;
  if (get === undefined || typeof was !== 'object' || was === null || typeof id !== 'string')
    return;
  const now = flat(seenByNow(ctx, user, (c) => get(c, id)));
  const patch = flat(args.patch);
  const changed = Object.entries(flat(was)).filter(
    ([field, value]) =>
      Object.hasOwn(now, field) &&
      Object.hasOwn(patch, field) &&
      plain(now[field]) !== plain(value) &&
      // Both made the same change: nothing is lost.
      plain(now[field]) !== plain(patch[field]),
  );
  if (changed.length === 0) return;
  throw new SamError(
    'CONFLICT',
    'Someone changed this while you had it open. Nothing of yours is saved yet.',
    { details: { changed: Object.fromEntries(changed.map(([f]) => [f, now[f] ?? null])) } },
  );
}

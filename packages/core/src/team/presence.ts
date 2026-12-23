import type { Ctx } from '../crm/context.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { getDeal } from '../crm/deals.js';
import { getProject } from '../crm/projects.js';
import type { Db } from '../db/database.js';
import { SamError } from '../errors.js';
import { getInvoice } from '../revenue/invoices.js';
import { getQuote } from '../revenue/quotes.js';

/**
 * Who has the same record open. Only kept in memory and forgotten after a moment without a
 * sign of life, so a closed laptop never leaves a name behind.
 */
const FORGET_AFTER_MS = 45_000;

interface Looking {
  name: string;
  writing: boolean;
  at: number;
}
export interface OtherPerson {
  name: string;
  writing: boolean;
}
const looking = new WeakMap<Db, Map<string, Map<string, Looking>>>();

/** Notes that `me` has `record` open, and tells who else has. The caller checks who may ask. */
export function lookingAt(
  whole: Ctx,
  record: string,
  me: { id: string; name: string },
  writing: boolean,
): OtherPerson[] {
  const all = looking.get(whole.db) ?? new Map<string, Map<string, Looking>>();
  looking.set(whole.db, all);
  const now = whole.now().getTime();
  for (const [key, people] of all) {
    for (const [id, p] of people) if (now - p.at > FORGET_AFTER_MS) people.delete(id);
    if (people.size === 0) all.delete(key);
  }
  const here = all.get(record) ?? new Map<string, Looking>();
  here.set(me.id, { name: me.name, writing, at: now });
  all.set(record, here);
  return [...here]
    .filter(([id]) => id !== me.id)
    .map(([, p]) => ({ name: p.name, writing: p.writing }));
}

const GET: Record<string, (ctx: Ctx, id: string) => unknown> = {
  contact: getContact,
  company: getCompany,
  deal: getDeal,
  project: getProject,
  quote: getQuote,
  invoice: getInvoice,
};

/** Who else has a contact, company, deal and so on open. `ctx` decides whether `me` may see it. */
export function recordPresence(
  ctx: Ctx,
  kind: string,
  id: string,
  me: { id: string; name: string },
  writing: boolean,
  whole: Ctx = ctx,
): OtherPerson[] {
  const get = Object.hasOwn(GET, kind) ? GET[kind] : undefined;
  if (get === undefined) throw new SamError('VALIDATION', `"${kind}" is not a kind of record`);
  get(ctx, id);
  return lookingAt(whole, `${kind}:${id}`, me, writing);
}

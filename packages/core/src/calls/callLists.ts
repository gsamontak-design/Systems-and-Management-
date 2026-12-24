import { z } from 'zod';
import { getContact, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { segmentMembers } from '../crm/segments.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { listBlocker } from './callChoices.js';
import { DIAL_CODES, dialNumber, refusedNumber } from './phoneNumbers.js';
import { phoneSettings } from './phoneSettings.js';

/**
 * Calling a list of people one after another. SAM only says who is next and why others are left
 * out: every call is started by a person's own click, and nobody is ever dialled by itself.
 */
export interface CallList {
  id: string;
  name: string;
  people: number;
  done: number;
  createdAt: string;
}

const LISTS = `SELECT l.id, l.name, l.created_at AS createdAt, count(p.contact_id) AS people,
    count(p.done_at) AS done
  FROM dial_lists l LEFT JOIN dial_people p ON p.list_id = l.id`;

export const callLists = (ctx: Ctx): CallList[] =>
  ctx.db.prepare(`${LISTS} GROUP BY l.id ORDER BY l.id DESC LIMIT 100`).all() as CallList[];

const MOST = 500;
const schema = z
  .object({
    name: z.string().trim().min(1).max(100),
    segmentId: z.string().min(1).optional(),
    contactIds: z.array(z.string().min(1)).max(MOST).optional(),
  })
  .strict();

export function makeCallList(ctx: Ctx, input: unknown): CallList {
  const v = parseInput(schema, input, 'call list');
  const ids = new Set(v.contactIds?.map((id) => getContact(ctx, id).id));
  let after: string | undefined;
  while (v.segmentId !== undefined && ids.size <= MOST) {
    const page = segmentMembers(ctx, v.segmentId, {
      limit: 200,
      ...(after === undefined ? {} : { after }),
    });
    for (const c of page.items) ids.add(c.id);
    if (page.nextCursor === null) break;
    after = page.nextCursor;
  }
  if (ids.size === 0) throw new SamError('VALIDATION', 'Choose a list with at least one person');
  if (ids.size > MOST) {
    throw new SamError('VALIDATION', `A call list has at most ${String(MOST)} people`);
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare('INSERT INTO dial_lists (id, name, created_by, created_at) VALUES (?, ?, ?, ?)')
      .run(id, v.name, ctx.actor?.kind === 'user' ? ctx.actor.id : null, timestamp(ctx));
    const add = ctx.db.prepare(
      'INSERT INTO dial_people (list_id, contact_id, position) VALUES (?, ?, ?)',
    );
    [...ids].forEach((contactId, i) => add.run(id, contactId, i));
  })();
  return getList(ctx, id);
}

function getList(ctx: Ctx, id: string): CallList {
  const row = ctx.db.prepare(`${LISTS} WHERE l.id = ? GROUP BY l.id`).get(id);
  if (row === undefined) throw notFound('Call list', id);
  return row as CallList;
}

export function deleteCallList(ctx: Ctx, id: string): void {
  getList(ctx, id);
  ctx.db.prepare('DELETE FROM dial_lists WHERE id = ?').run(id);
}

/** Countries with one time zone, as far as calling hours go. */
const ZONES: Record<string, string> = Object.fromEntries(
  `GB:Europe/London IE:Europe/Dublin NZ:Pacific/Auckland IN:Asia/Kolkata ZA:Africa/Johannesburg
   SG:Asia/Singapore MY:Asia/Kuala_Lumpur PH:Asia/Manila HK:Asia/Hong_Kong AE:Asia/Dubai
   SA:Asia/Riyadh QA:Asia/Qatar KW:Asia/Kuwait IL:Asia/Jerusalem PK:Asia/Karachi BD:Asia/Dhaka
   LK:Asia/Colombo NP:Asia/Kathmandu KE:Africa/Nairobi NG:Africa/Lagos GH:Africa/Accra
   UG:Africa/Kampala TZ:Africa/Dar_es_Salaam EG:Africa/Cairo MA:Africa/Casablanca FR:Europe/Paris
   DE:Europe/Berlin IT:Europe/Rome NL:Europe/Amsterdam BE:Europe/Brussels LU:Europe/Luxembourg
   CH:Europe/Zurich AT:Europe/Vienna DK:Europe/Copenhagen SE:Europe/Stockholm NO:Europe/Oslo
   FI:Europe/Helsinki IS:Atlantic/Reykjavik PL:Europe/Warsaw CZ:Europe/Prague SK:Europe/Bratislava
   HU:Europe/Budapest RO:Europe/Bucharest BG:Europe/Sofia GR:Europe/Athens CY:Asia/Nicosia
   MT:Europe/Malta HR:Europe/Zagreb SI:Europe/Ljubljana RS:Europe/Belgrade EE:Europe/Tallinn
   LV:Europe/Riga LT:Europe/Vilnius UA:Europe/Kyiv TR:Europe/Istanbul AR:America/Argentina/Buenos_Aires
   CO:America/Bogota PE:America/Lima JP:Asia/Tokyo KR:Asia/Seoul TW:Asia/Taipei TH:Asia/Bangkok
   VN:Asia/Ho_Chi_Minh`
    .split(/\s+/)
    .map((x) => [x.slice(0, 2), x.slice(3)]),
);
const names = new Intl.DisplayNames(['en'], { type: 'region' });
const BY_NAME = new Map(
  Object.keys(DIAL_CODES).map((code) => [(names.of(code) ?? code).toLowerCase(), code]),
);
const SHORT: Record<string, string> = {
  uk: 'GB',
  usa: 'US',
  uae: 'AE',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
};

/** Their country, from their record or else from the number itself; null when it can't be told. */
function countryOf(contact: Contact, number: string): string | null {
  const said = contact.country?.trim().toLowerCase();
  if (said !== undefined && said !== '') {
    return SHORT[said] ?? BY_NAME.get(said) ?? (said.length === 2 ? said.toUpperCase() : null);
  }
  const codes = Object.entries(DIAL_CODES).filter(([, c]) => number.startsWith(`+${c}`));
  return codes.length === 1 ? (codes[0]?.[0] ?? null) : null;
}

/** The time where they are, and whether SAM knows it or had to take the business's own. */
export function timeThere(
  ctx: Ctx,
  contact: Contact,
  number: string,
): { clock: string; day: number; known: boolean } {
  const zone = ZONES[countryOf(contact, number) ?? ''];
  const w = wallTime(ctx.now(), zone ?? getSettings(ctx)?.timezone ?? 'UTC');
  return {
    clock: `${String(w.h).padStart(2, '0')}:${String(w.mi).padStart(2, '0')}`,
    day: new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay(),
    known: zone !== undefined,
  };
}

/** Why not to call this person now, or null. `later`: another time would do. */
function whyNot(ctx: Ctx, contact: Contact): { reason: string; later: boolean } | null {
  const blocked = listBlocker(ctx, contact);
  if (blocked !== null) return { reason: blocked, later: false };
  const { country, hours, restDays } = phoneSettings(ctx);
  const refused = refusedNumber(contact.phone ?? '', country);
  if (refused !== null) return { reason: refused, later: false };
  if (restDays > 0) {
    const since = new Date(ctx.now().getTime() - restDays * 86_400_000).toISOString();
    const called = ctx.db
      .prepare(
        "SELECT 1 FROM events WHERE contact_id = ? AND type = 'call.logged' AND occurred_at > ?",
      )
      .get(contact.id, since);
    if (called !== undefined) return { reason: 'Called in the last few days', later: true };
  }
  const there = timeThere(ctx, contact, dialNumber(contact.phone ?? '', country) ?? '');
  const days = getSettings(ctx)?.businessHours?.days ?? [1, 2, 3, 4, 5];
  if (!days.includes(there.day) || there.clock < hours.from || there.clock >= hours.until) {
    return {
      reason: `It is ${there.clock} where they are, outside your calling hours`,
      later: true,
    };
  }
  return null;
}

export interface NextCall {
  list: CallList;
  next: { contact: Contact; clock: string; clockKnown: boolean } | null;
  /** People left out for now, with the reason. */
  left: { contactId: string; name: string; reason: string; later: boolean }[];
}

const nameOf = (c: Contact) =>
  [c.firstName, c.lastName].filter((x) => x !== null).join(' ') ||
  (c.email ?? c.phone ?? 'Someone without a name');

/** Who to call next on a list, and who is left out and why. */
export function nextCall(ctx: Ctx, listId: string): NextCall {
  const list = getList(ctx, listId);
  const ids = ctx.db
    .prepare(
      'SELECT contact_id FROM dial_people WHERE list_id = ? AND done_at IS NULL ORDER BY position',
    )
    .pluck()
    .all(listId) as string[];
  let next: NextCall['next'] = null;
  const left: NextCall['left'] = [];
  for (const id of ids) {
    const contact = getContact(ctx, id);
    const why = whyNot(ctx, contact);
    if (why !== null) left.push({ contactId: id, name: nameOf(contact), ...why });
    else if (next === null) {
      const number = dialNumber(contact.phone ?? '', phoneSettings(ctx).country) ?? '';
      const there = timeThere(ctx, contact, number);
      next = { contact, clock: there.clock, clockKnown: there.known };
    }
  }
  return { list, next, left };
}

/** Goes on without calling this person. */
export function skipOnList(ctx: Ctx, listId: string, contactId: string): NextCall {
  ctx.db
    .prepare(
      "UPDATE dial_people SET outcome = 'skipped', done_at = ? WHERE list_id = ? AND contact_id = ?",
    )
    .run(timestamp(ctx), listId, contactId);
  return nextCall(ctx, listId);
}

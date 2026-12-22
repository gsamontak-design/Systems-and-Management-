import { z } from 'zod';
import { SamError } from '../errors.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';
import { audit } from '../team/audit.js';
import { distanceKm } from '../util/distanceKm.js';
import { parseCoordinates } from '../util/parseCoordinates.js';
import { NAMES } from './aiUndo.js';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { logChanges } from './history.js';
import { parseInput } from './validation.js';

/**
 * Where customers are, and who is near whom. It all works on this computer from coordinates
 * people type in or import. Finding coordinates from a postcode asks an outside service, so it
 * is off until the owner turns it on; then only the postcode, region and country go out, one
 * address at a time, and each answer is kept so no address is ever asked twice.
 */
export const PLACED = ['contact', 'company'] as const;
export type Placed = (typeof PLACED)[number];

export interface Place {
  lat: number;
  lng: number;
  source: 'typed' | 'import' | 'lookup';
}

const TABLE: Record<Placed, string> = { contact: 'contacts', company: 'companies' };
const read: Record<Placed, (ctx: Ctx, id: string) => object> = {
  contact: getContact,
  company: getCompany,
};

export function getPlace(ctx: Ctx, type: Placed, id: string): Place | null {
  return (
    (ctx.db.prepare(`SELECT lat, lng, source FROM map_places WHERE ${type}_id = ?`).get(id) as
      Place | undefined) ?? null
  );
}

function write(
  ctx: Ctx,
  type: Placed,
  id: string,
  at: { lat: number; lng: number },
  source: Place['source'],
  lookedUp: string | null = null,
): void {
  ctx.db
    .prepare(
      `INSERT INTO map_places (id, ${type}_id, lat, lng, source, looked_up, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (${type}_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng,
         source = excluded.source, looked_up = excluded.looked_up, updated_at = excluded.updated_at`,
    )
    .run(ctx.newId(), id, at.lat, at.lng, source, lookedUp, timestamp(ctx));
}

const textOf = (p: Place | null) => (p === null ? null : `${String(p.lat)}, ${String(p.lng)}`);

const placeSchema = z
  .object({ type: z.enum(PLACED), id: z.string().min(1), text: z.string().max(100).nullable() })
  .strict();

/** Sets where someone is from what was typed or copied from a map; empty takes it off. */
export function setPlace(
  ctx: Ctx,
  input: z.input<typeof placeSchema>,
  source: 'typed' | 'import' = 'typed',
): Place | null {
  const v = parseInput(placeSchema, input, 'place');
  read[v.type](ctx, v.id);
  const text = (v.text ?? '').trim();
  const at = text === '' ? null : parseCoordinates(text);
  if (at === null && text !== '') {
    throw new SamError(
      'VALIDATION',
      `“${text}” is not a latitude and longitude like 51.5074, -0.1278`,
    );
  }
  return ctx.db.transaction(() => {
    const before = getPlace(ctx, v.type, v.id);
    if (at === null) ctx.db.prepare(`DELETE FROM map_places WHERE ${v.type}_id = ?`).run(v.id);
    else write(ctx, v.type, v.id, at, source);
    const after = getPlace(ctx, v.type, v.id);
    const as = (p: Place | null) => ({ id: v.id, custom: {}, place: textOf(p) });
    logChanges(ctx, v.type, as(before), as(after), ['place']);
    return after;
  })();
}

export interface MapSpot {
  type: Placed;
  id: string;
  name: string;
  lat: number;
  lng: number;
  /** From the middle of the search, when there is one. */
  km: number | null;
}

export interface CustomerMap {
  spots: MapSpot[];
  /** Everyone placed on the map (and in reach), when more than are listed. */
  total: number;
  /** What was measured from, when it is a person, a company or typed coordinates. */
  from: { name: string; lat: number; lng: number } | null;
  /** How many have no place yet. */
  unplaced: number;
}

const MAX_SPOTS = 1000;
const mapSchema = z
  .object({
    type: z.enum(PLACED).optional(),
    /** Measure from this person or company, or from typed coordinates. */
    near: z
      .union([z.object({ type: z.enum(PLACED), id: z.string().min(1) }).strict(), z.string()])
      .optional(),
    withinKm: z.number().positive().max(20_100).optional(),
    limit: z.number().int().min(1).max(MAX_SPOTS).optional(),
  })
  .strict();

/** Customers on the map; with `near`, the closest first and how far each is in a straight line. */
export function customerMap(ctx: Ctx, input: z.input<typeof mapSchema> = {}): CustomerMap {
  const v = parseInput(mapSchema, input, 'map');
  let from: CustomerMap['from'] = null;
  if (typeof v.near === 'string') {
    const at = parseCoordinates(v.near);
    if (at === null) {
      throw new SamError(
        'VALIDATION',
        `“${v.near}” is not a latitude and longitude like 51.5074, -0.1278`,
      );
    }
    from = { name: v.near.trim(), ...at };
  } else if (v.near !== undefined) {
    read[v.near.type](ctx, v.near.id);
    const name = ctx.db.prepare(NAMES[v.near.type]).pluck().get(v.near.id) as string | null;
    const at = getPlace(ctx, v.near.type, v.near.id);
    if (at === null) {
      throw new SamError('CONFLICT', `${name ?? 'This record'} has no place on the map yet`);
    }
    from = { name: name ?? 'No name', lat: at.lat, lng: at.lng };
  }
  const types: readonly Placed[] = v.type === undefined ? PLACED : [v.type];
  // shortcut: measures everyone placed; a grid index if anyone has more than ~50,000 places.
  const spots = types.flatMap((type) =>
    (
      ctx.db
        .prepare(
          `SELECT m.lat, m.lng, x.id, ${
            type === 'company'
              ? 'x.name'
              : `coalesce(nullif(trim(coalesce(x.first_name, '') || ' ' || coalesce(x.last_name, '')), ''), x.email, x.phone, 'No name') AS name`
          }
           FROM map_places m JOIN ${TABLE[type]} x ON x.id = m.${type}_id
           WHERE x.archived_at IS NULL ORDER BY name, x.id`,
        )
        .all() as Omit<MapSpot, 'type' | 'km'>[]
    ).map((s): MapSpot => ({ ...s, type, km: from === null ? null : distanceKm(from, s) })),
  );
  const near = v.near;
  const within = v.withinKm ?? Infinity;
  const kept = spots.filter(
    (s) =>
      (s.km ?? 0) <= within &&
      !(typeof near === 'object' && near.type === s.type && near.id === s.id),
  );
  if (from !== null) kept.sort((a, b) => (a.km ?? 0) - (b.km ?? 0));
  const unplaced = types.reduce(
    (sum, type) =>
      sum +
      (ctx.db
        .prepare(
          `SELECT count(*) FROM ${TABLE[type]} x WHERE x.archived_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM map_places m WHERE m.${type}_id = x.id)`,
        )
        .pluck()
        .get() as number),
    0,
  );
  return { spots: kept.slice(0, v.limit ?? MAX_SPOTS), total: kept.length, from, unplaced };
}

// ---- Finding coordinates from an address (off until the owner turns it on) -------------------

/** The free OpenStreetMap search. Its rules are at the second address. */
export const LOOKUP_URL = 'https://nominatim.openstreetmap.org/search';
export const LOOKUP_RULES_URL = 'https://operations.osmfoundation.org/policies/nominatim/';
/** The service allows 4 a minute for work like this, and small amounts only. */
export const LOOKUP_EVERY_MS = 20_000;
const LOOKUPS_A_DAY = 200;
const META_KEY = 'address_lookup';

const settingsSchema = z.object({ on: z.boolean(), url: z.string() });
export interface AddressLookup {
  on: boolean;
  /** The service asked. Another one that answers the same way can be used instead. */
  url: string;
  rulesUrl: string;
  /** Addresses still to ask about, and how many had no answer. */
  waiting: number;
  notFound: number;
  /** Asked in the last 24 hours, out of the most SAM asks in a day. */
  askedToday: number;
  perDay: number;
}

function saved(ctx: Ctx): z.output<typeof settingsSchema> {
  const raw = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(META_KEY) as string | undefined;
  return raw === undefined ? { on: false, url: LOOKUP_URL } : settingsSchema.parse(JSON.parse(raw));
}

export const addressLookupOn = (ctx: Ctx): boolean => saved(ctx).on;

/** What is sent, and nothing else. A country alone says too little to place anyone. */
const ADDRESS = `CASE WHEN coalesce(nullif(trim(x.postcode), ''), nullif(trim(x.region), '')) IS NULL THEN NULL
  ELSE trim(trim(coalesce(trim(x.postcode), '') || ', ' || coalesce(trim(x.region), ''), ', ')
    || ', ' || coalesce(trim(x.country), ''), ', ') END`;

/** Everyone whose place should come from their address: none yet, or the address has changed. */
const TODO = PLACED.map(
  (type) => `SELECT '${type}' AS type, x.id, ${ADDRESS} AS address, m.id IS NOT NULL AS placed
    FROM ${TABLE[type]} x LEFT JOIN map_places m ON m.${type}_id = x.id
    WHERE x.archived_at IS NULL AND ${ADDRESS} IS NOT NULL
      AND (m.id IS NULL OR (m.source = 'lookup' AND m.looked_up <> ${ADDRESS}))`,
).join(' UNION ALL ');

const askedSince = (ctx: Ctx) =>
  ctx.db
    .prepare('SELECT count(*) FROM address_lookups WHERE asked_at > ?')
    .pluck()
    .get(new Date(ctx.now().getTime() - 86_400_000).toISOString()) as number;

export function addressLookup(ctx: Ctx): AddressLookup {
  const count = (which: string) =>
    ctx.db
      .prepare(
        `SELECT count(DISTINCT t.address) FROM (${TODO}) t
         LEFT JOIN address_lookups a ON a.address = t.address WHERE ${which}`,
      )
      .pluck()
      .get() as number;
  return {
    ...saved(ctx),
    rulesUrl: LOOKUP_RULES_URL,
    waiting: count('a.address IS NULL'),
    notFound: count('a.address IS NOT NULL AND a.lat IS NULL'),
    askedToday: askedSince(ctx),
    perDay: LOOKUPS_A_DAY,
  };
}

const changeSchema = z
  .object({
    on: z.boolean(),
    url: z
      .url({ protocol: /^https$/, error: 'must be a web address starting with https://' })
      .max(500)
      .optional(),
  })
  .strict();

export function setAddressLookup(ctx: Ctx, input: z.input<typeof changeSchema>): AddressLookup {
  const v = parseInput(changeSchema, input, 'address lookup');
  const url = v.url ?? saved(ctx).url;
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(META_KEY, JSON.stringify({ on: v.on, url }));
  audit(ctx, {
    action: 'address_lookup.changed',
    summary: v.on
      ? `Finding places from postcodes was turned on: postcodes, regions and countries go to ${new URL(url).hostname}`
      : 'Finding places from postcodes was turned off',
  });
  return addressLookup(ctx);
}

const replySchema = z.array(z.object({ lat: z.coerce.number(), lon: z.coerce.number() })).max(50);

/** Puts everyone whose address already has an answer on the map, without asking anything. */
function useAnswers(ctx: Ctx): number {
  const known = ctx.db
    .prepare(
      `SELECT t.*, a.lat, a.lng FROM (${TODO}) t JOIN address_lookups a ON a.address = t.address
       WHERE a.lat IS NOT NULL OR t.placed = 1`,
    )
    .all() as {
    type: Placed;
    id: string;
    address: string;
    lat: number | null;
    lng: number | null;
  }[];
  ctx.db.transaction(() => {
    for (const k of known) {
      if (k.lat !== null && k.lng !== null) {
        write(ctx, k.type, k.id, { lat: k.lat, lng: k.lng }, 'lookup', k.address);
      } else {
        // They moved and the new address can't be found: the old spot would be wrong.
        ctx.db.prepare(`DELETE FROM map_places WHERE ${k.type}_id = ?`).run(k.id);
      }
    }
  })();
  return known.length;
}

/**
 * Asks about one address nobody has asked about yet, and puts everyone at it on the map.
 * Run on a slow timer: never more than one request each time.
 */
export async function lookUpNextPlace(ctx: Ctx, deps: PublicFetchDeps = {}): Promise<boolean> {
  const { on, url } = saved(ctx);
  if (!on) return false;
  useAnswers(ctx);
  if (askedSince(ctx) >= LOOKUPS_A_DAY) return false;
  const address = ctx.db
    .prepare(
      `SELECT t.address FROM (${TODO}) t WHERE NOT EXISTS
         (SELECT 1 FROM address_lookups a WHERE a.address = t.address) ORDER BY t.id LIMIT 1`,
    )
    .pluck()
    .get() as string | undefined;
  if (address === undefined) return false;
  const ask = new URL(url);
  ask.searchParams.set('q', address);
  ask.searchParams.set('format', 'jsonv2');
  ask.searchParams.set('limit', '1');
  let res: Response;
  try {
    res = await publicFetch(
      ask,
      {
        // Names the app, as the service asks; nothing about the business.
        headers: { 'User-Agent': 'SAM-CRM address lookup', Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      },
      deps,
    );
  } catch (cause) {
    throw new SamError('CONFLICT', 'Could not reach the address service', { cause });
  }
  if (res.status === 403 || res.status === 429) {
    setAddressLookup(ctx, { on: false });
    throw new SamError(
      'CONFLICT',
      'The address service asked SAM to stop, so finding places from postcodes was turned off',
    );
  }
  if (!res.ok) {
    throw new SamError('CONFLICT', `The address service answered ${String(res.status)}`);
  }
  const reply = replySchema.safeParse(await res.json().catch(() => null));
  if (!reply.success) {
    throw new SamError('CONFLICT', 'The address service sent something unexpected');
  }
  const [found] = reply.data;
  const at =
    found !== undefined && Math.abs(found.lat) <= 90 && Math.abs(found.lon) <= 180 ? found : null;
  ctx.db
    .prepare(
      'INSERT INTO address_lookups (address, lat, lng, asked_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    )
    .run(address, at?.lat ?? null, at?.lon ?? null, timestamp(ctx));
  useAnswers(ctx);
  return true;
}

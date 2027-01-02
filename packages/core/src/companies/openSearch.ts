import { z } from 'zod';
import { askService } from '../ai/webLookup.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { companyDomainFromEmail, normalizeEmail } from '../crm/normalize.js';
import { LOOKUP_URL } from '../crm/places.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { siteAddress } from '../marketing/siteCheck.js';
import type { PublicFetchDeps } from '../security/publicFetch.js';
import { EMAIL_COUNTRIES } from './emailLaw.js';
import { KINDS_ELSEWHERE, KINDS_OF_BUSINESS } from './kinds.js';
import { isGeneralAddress } from './ownSite.js';
import { MOST_FOUND } from './registers.js';

/**
 * Two more open sources of companies, without a key. The French register lists every firm in
 * France (sole traders are left out: they count as private people). OpenStreetMap has businesses
 * with a door in every country, as volunteers put them there: never all of them.
 */
const FRANCE = 'https://recherche-entreprises.api.gouv.fr/search';
/** The free public server for searching OpenStreetMap. */
export const MAP_SEARCH_URL = 'https://overpass-api.de/api/interpreter';
/**
 * shortcut: the public servers are shared by all who use SAM, and ask each app for about 50
 * searches a day; with many customers SAM needs a paid or own server in `saveMapSearch`.
 */
const SEARCHES_A_DAY = 10;
const META_KEY = 'map_search';

export interface OpenCompany {
  /** Its number in the register, or its place on the map such as "node/123". */
  number: string;
  name: string;
  address: string | null;
  postcode: string | null;
  country: string | null;
  industry: string | null;
  website: string | null;
  phone: string | null;
  email: string | null;
}
export interface OpenSearch {
  kind: string;
  town: string;
  words: string;
}

const text = z.string().nullish();
async function ask<S extends z.ZodType>(
  url: URL,
  schema: S,
  deps: PublicFetchDeps,
): Promise<z.output<S>> {
  let answer: unknown;
  try {
    answer = await askService(url, {}, deps);
  } catch (error) {
    // A page where data should be: below.
    if (!(error instanceof SyntaxError)) throw error;
  }
  const read = schema.safeParse(answer);
  if (!read.success) {
    throw new SamError('CONFLICT', `${url.hostname} sent an answer SAM can’t read`);
  }
  return read.data;
}

// ---- The French register ----
const frenchList = z.object({
  results: z.array(
    z.object({
      siren: z.string().regex(/^\d{9}$/),
      nom_complet: z.string().min(1),
      nature_juridique: text,
      siege: z.object({ adresse: text, code_postal: text }).nullish(),
    }),
  ),
});

/** Firms in France still going. The kind, the town and the words go out, and nothing else. */
export async function searchFrance(
  by: OpenSearch,
  deps: PublicFetchDeps = {},
): Promise<{ found: OpenCompany[]; more: boolean }> {
  const postcode = /^\d{5}$/.test(by.town);
  const words = [by.words, postcode ? '' : by.town].filter((t) => t !== '').join(' ');
  const url = new URL(FRANCE);
  url.search = new URLSearchParams({
    ...(words === '' ? {} : { q: words }),
    ...(postcode ? { code_postal: by.town } : {}),
    ...(by.kind === '' ? {} : { activite_principale: KINDS_ELSEWHERE[by.kind]?.france ?? '' }),
    etat_administratif: 'A',
    est_entrepreneur_individuel: 'false',
    // Who runs them is not asked for.
    minimal: 'true',
    include: 'siege',
    per_page: '25',
  }).toString();
  const { results } = await ask(url, frenchList, deps);
  return {
    found: results
      .filter((r) => r.nature_juridique?.startsWith('1') !== true)
      .map((r) => {
        const code = r.siege?.code_postal ?? null;
        const address = r.siege?.adresse ?? null;
        return {
          number: r.siren,
          name: r.nom_complet.slice(0, 200),
          address:
            (code === null ? address : address?.replace(` ${code} `, ', '))?.slice(0, 300) ?? null,
          postcode: code,
          country: 'France',
          industry: KINDS_OF_BUSINESS[by.kind] ?? null,
          website: null,
          phone: null,
          email: null,
        };
      }),
    more: results.length >= 25,
  };
}

// ---- OpenStreetMap ----
const settingsShape = z.object({ url: z.string(), day: z.string(), searches: z.number() });
function saved(ctx: Ctx): z.output<typeof settingsShape> {
  const raw = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(META_KEY) as string | undefined;
  return raw === undefined
    ? { url: MAP_SEARCH_URL, day: '', searches: 0 }
    : settingsShape.parse(JSON.parse(raw));
}
const save = (ctx: Ctx, v: z.output<typeof settingsShape>) =>
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
    .run(META_KEY, JSON.stringify(v));

export const mapSearchUrl = (ctx: Ctx): string => saved(ctx).url;
/** Another server that answers the same way, paid or the owner's own; empty is the free one. */
export function saveMapSearch(ctx: Ctx, url: unknown): { url: string } {
  const v = parseInput(
    z.union([
      z.literal(''),
      z
        .url({ protocol: /^https$/, error: 'must be a web address starting with https://' })
        .max(500),
    ]),
    url,
    'address',
  );
  save(ctx, { ...saved(ctx), url: v || MAP_SEARCH_URL });
  return { url: mapSearchUrl(ctx) };
}

const towns = z.array(
  z.object({
    display_name: z.string(),
    /** South, north, west, east. */
    boundingbox: z.array(z.coerce.number()).length(4),
  }),
);
const mapList = z.object({
  elements: z.array(
    z.object({
      type: z.enum(['node', 'way', 'relation']),
      id: z.number().int(),
      tags: z.record(z.string(), z.string()).default({}),
    }),
  ),
  remark: text,
});

/** A page on a site of others says little about the firm, and is not its own domain. */
const NOT_THEIRS = /(^|\.)(facebook|instagram|linkedin|yelp|linktr|google|twitter|x)\.[a-z]{2,3}$/;
function ownSite(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const url = siteAddress(raw.split(';')[0] ?? '');
    return NOT_THEIRS.test(url.hostname) ? null : url.href;
  } catch {
    return null;
  }
}
function ownEmail(raw: string | undefined): string | null {
  const email = normalizeEmail(raw?.split(';')[0] ?? '');
  return email !== null && isGeneralAddress(email) && companyDomainFromEmail(email) !== null
    ? email
    : null;
}

/** Only letters, numbers and spaces reach the search: nothing typed can change what it asks. */
const safe = (t: string) => t.replace(/[^\p{L}\p{N} ]+/gu, '.').trim();

function questionFor(by: OpenSearch, box: string): string {
  const named = by.words === '' ? '' : `["name"~"${safe(by.words)}",i]`;
  const kind = KINDS_ELSEWHERE[by.kind];
  const business = '[~"^(shop|craft|office)$"~"."]';
  const parts =
    kind === undefined
      ? [`${named}${business}`]
      : [
          ...kind.map.map((t) => `["${t.replace('=', '"="')}"]["name"]${named}`),
          ...(kind.named === undefined ? [] : [`["name"~"${kind.named}",i]${business}${named}`]),
        ];
  const all = parts.map((p) => `nwr${p}(${box});`).join('');
  return `[out:json][timeout:12];(${all});out tags ${String(MOST_FOUND * 2)};`;
}

/** Businesses on the map in one town, those with a website first. */
export async function searchMap(
  ctx: Ctx,
  by: OpenSearch & { country: string },
  deps: PublicFetchDeps = {},
): Promise<{ found: OpenCompany[]; more: boolean; place: string | null }> {
  const country = EMAIL_COUNTRIES.find((c) => c.code === by.country);
  if (country === undefined) throw new SamError('VALIDATION', 'Choose a country');
  if (by.town === '') throw new SamError('VALIDATION', 'Type a town');
  if (by.kind === '' && safe(by.words).replaceAll('.', '').length < 3) {
    throw new SamError('VALIDATION', 'Choose a kind of business, or type words from the name');
  }
  const s = saved(ctx);
  const day = timestamp(ctx).slice(0, 10);
  const searches = s.day === day ? s.searches : 0;
  if (s.url === MAP_SEARCH_URL && searches >= SEARCHES_A_DAY) {
    throw new SamError(
      'CONFLICT',
      `The free map allows ${String(SEARCHES_A_DAY)} searches a day. Go on tomorrow.`,
    );
  }
  const where = new URL(LOOKUP_URL);
  where.search = new URLSearchParams({
    q: by.town,
    countrycodes: country.code.toLowerCase(),
    featureType: 'settlement',
    format: 'jsonv2',
    limit: '1',
  }).toString();
  const [town] = await ask(where, towns, deps);
  if (town === undefined) return { found: [], more: false, place: null };
  const [south = 0, north = 0, west = 0, east = 0] = town.boundingbox;
  if (north - south > 2 || Math.abs(east - west) > 2) {
    throw new SamError('VALIDATION', `${town.display_name} is too large. Type a town or city.`);
  }
  save(ctx, { ...s, day, searches: searches + 1 });
  const url = new URL(s.url);
  url.searchParams.set('data', questionFor(by, [south, west, north, east].join(',')));
  const { elements, remark } = await ask(url, mapList, deps);
  if (elements.length === 0 && /error|timed out/i.test(remark ?? '')) {
    throw new SamError('CONFLICT', 'The free map is busy. Try again in a minute.');
  }
  const names = new Set<string>();
  const found = elements.flatMap((e): OpenCompany[] => {
    const t = e.tags;
    const name = t.name?.trim().slice(0, 200) ?? '';
    // Branches of one firm are one line.
    if (name === '' || names.has(name.toLowerCase())) return [];
    names.add(name.toLowerCase());
    const number = t['addr:housenumber'];
    const street = t['addr:street'];
    const line = [number, street].filter((x) => x !== undefined).join(' ');
    return [
      {
        number: `${e.type}/${String(e.id)}`,
        name,
        address:
          [line, t['addr:city'] ?? '']
            .filter((x) => x !== '')
            .join(', ')
            .slice(0, 300) || null,
        postcode: t['addr:postcode']?.slice(0, 20) ?? null,
        country: country.name,
        industry: KINDS_OF_BUSINESS[by.kind] ?? null,
        website: ownSite(t.website ?? t['contact:website']),
        phone: (t.phone ?? t['contact:phone'])?.split(';')[0]?.trim().slice(0, 40) ?? null,
        email: ownEmail(t.email ?? t['contact:email']),
      },
    ];
  });
  found.sort((a, b) => Number(b.website !== null) - Number(a.website !== null));
  return {
    found: found.slice(0, MOST_FOUND),
    more: elements.length >= MOST_FOUND * 2 || found.length > MOST_FOUND,
    place: town.display_name,
  };
}

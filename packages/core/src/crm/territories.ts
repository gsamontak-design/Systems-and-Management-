import { z } from 'zod';
import { SamError } from '../errors.js';
import { whoCovers } from '../team/away.js';
import { getCompany, updateCompany } from './companies.js';
import { updateContact } from './contacts.js';
import { hot, timestamp, type Ctx } from './context.js';
import { checkOwner } from './owners.js';
import { notFound, parseInput } from './validation.js';

/**
 * Territories: who looks after which customers, by place, industry and size. The first
 * territory (in the order set) that fits a new contact or company gives it its owner, before
 * leads are shared out in turn. A contact without its own address uses its company's.
 */
const words = z.array(z.string().trim().min(1).max(100)).max(300);
const rulesSchema = z
  .object({
    /** Any of these; an empty list means anywhere. Every kind of rule given must fit. */
    countries: words.default([]),
    regions: words.default([]),
    /** The start of the postcode, e.g. "SW1" or "90". */
    postcodes: words.default([]),
    industries: words.default([]),
    minEmployees: z.number().int().min(0).nullable().default(null),
    maxEmployees: z.number().int().min(0).nullable().default(null),
  })
  .strict()
  .refine(
    (r) =>
      r.countries.length + r.regions.length + r.postcodes.length + r.industries.length > 0 ||
      r.minEmployees !== null ||
      r.maxEmployees !== null,
    'say at least one thing about who belongs here',
  )
  .refine(
    (r) => r.minEmployees === null || r.maxEmployees === null || r.minEmployees <= r.maxEmployees,
    'the smallest size is bigger than the largest',
  );
export type TerritoryRules = z.output<typeof rulesSchema>;

const territorySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    ownerId: z.string().min(1),
    rules: rulesSchema,
  })
  .strict();
export type TerritoryInput = z.input<typeof territorySchema>;

export interface Territory {
  id: string;
  name: string;
  position: number;
  ownerId: string;
  rules: TerritoryRules;
}

interface Row {
  id: string;
  name: string;
  position: number;
  owner_id: string;
  rules: string;
}

const fromRow = (r: Row): Territory => ({
  id: r.id,
  name: r.name,
  position: r.position,
  ownerId: r.owner_id,
  rules: JSON.parse(r.rules) as TerritoryRules,
});

export function listTerritories(ctx: Ctx): Territory[] {
  return (ctx.db.prepare('SELECT * FROM territories ORDER BY position, id').all() as Row[]).map(
    fromRow,
  );
}

function getTerritory(ctx: Ctx, id: string): Territory {
  const row = ctx.db.prepare('SELECT * FROM territories WHERE id = ?').get(id) as Row | undefined;
  if (row === undefined) throw notFound('Territory', id);
  return fromRow(row);
}

/** Makes a territory, or changes the one with this id. New ones go last. */
export function saveTerritory(ctx: Ctx, input: TerritoryInput, id?: string): Territory {
  const v = parseInput(territorySchema, input, 'territory');
  const current = id === undefined ? null : getTerritory(ctx, id);
  if (v.ownerId !== current?.ownerId) checkOwner(ctx, v.ownerId);
  const twin = ctx.db
    .prepare('SELECT 1 FROM territories WHERE name = ? AND id IS NOT ?')
    .get(v.name, current?.id ?? null);
  if (twin !== undefined) {
    throw new SamError('CONFLICT', `There is already a territory called "${v.name}"`);
  }
  const at = timestamp(ctx);
  const key = current?.id ?? ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO territories (id, name, position, owner_id, rules, created_at, updated_at)
       VALUES (@id, @name, (SELECT coalesce(max(position), 0) + 1 FROM territories), @owner, @rules, @at, @at)
       ON CONFLICT(id) DO UPDATE SET name = @name, owner_id = @owner, rules = @rules, updated_at = @at`,
    )
    .run({ id: key, name: v.name, owner: v.ownerId, rules: JSON.stringify(v.rules), at });
  return getTerritory(ctx, key);
}

/** Records keep the owner the territory gave them. */
export function deleteTerritory(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM territories WHERE id = ?').run(getTerritory(ctx, id).id);
}

/** Sets the order they are tried in; `ids` must name every territory once. */
export function orderTerritories(ctx: Ctx, ids: string[]): Territory[] {
  const have = listTerritories(ctx).map((t) => t.id);
  if (ids.length !== have.length || !have.every((id) => ids.includes(id))) {
    throw new SamError('CONFLICT', 'The territories changed; look at the list again');
  }
  const set = ctx.db.prepare('UPDATE territories SET position = ? WHERE id = ?');
  ctx.db.transaction(() => {
    ids.forEach((id, i) => set.run(i + 1, id));
  })();
  return listTerritories(ctx);
}

interface Facts {
  country?: string | null | undefined;
  region?: string | null | undefined;
  postcode?: string | null | undefined;
  industry?: string | null | undefined;
  employees?: number | null | undefined;
}

const plain = (s: string) => s.trim().toLowerCase();
const ALIASES: Record<string, string> = { uk: 'GB', usa: 'US', uae: 'AE' };
const countryNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
/** "GB", "UK" and "United Kingdom" are the same country. */
function countryKey(raw: string): string {
  const code = ALIASES[plain(raw)] ?? raw.trim().toUpperCase();
  const name = /^[A-Z]{2}$/.test(code) ? countryNames.of(code) : undefined;
  return plain(name ?? raw);
}
const postcodeKey = (s: string) => s.toLowerCase().replace(/[\s-]/g, '');

/** Whether every kind of rule given fits. A record without the detail asked for doesn't fit. */
export function fitsTerritory(rules: TerritoryRules, f: Facts): boolean {
  const among = (
    list: string[],
    value: string | null | undefined,
    key: (s: string) => string,
    same = (a: string, b: string) => a === b,
  ) => {
    if (list.length === 0) return true;
    if (value === null || value === undefined) return false;
    const v = key(value);
    return list.some((x) => same(v, key(x)));
  };
  const size = f.employees ?? null;
  return (
    among(rules.countries, f.country, countryKey) &&
    among(rules.regions, f.region, plain) &&
    among(rules.postcodes, f.postcode, postcodeKey, (a, b) => a.startsWith(b)) &&
    among(rules.industries, f.industry, plain) &&
    (rules.minEmployees === null || (size !== null && size >= rules.minEmployees)) &&
    (rules.maxEmployees === null || (size !== null && size <= rules.maxEmployees))
  );
}

/** Territories whose owner can still sign in, in the order they are tried. */
const active = (ctx: Ctx): Territory[] =>
  (
    hot(
      ctx,
      `SELECT t.* FROM territories t JOIN users u ON u.id = t.owner_id AND u.disabled_at IS NULL
         ORDER BY t.position, t.id`,
    ).all() as Row[]
  ).map(fromRow);

type Place = Pick<Facts, 'country' | 'region' | 'postcode'>;
/** A person's own address (as a whole) or else their company's, with the company's other facts. */
function personFacts(own: Place, company: Facts | null): Facts {
  const has = (own.country ?? own.region ?? own.postcode ?? null) !== null;
  return { ...company, ...(has ? { country: null, region: null, postcode: null, ...own } : {}) };
}

/** Who should look after this record by its territory, or null when none fits. */
export function territoryOwner(
  ctx: Ctx,
  facts: Facts,
  companyId: string | null = null,
): string | null {
  const territories = active(ctx);
  if (territories.length === 0) return null;
  const f = companyId === null ? facts : personFacts(facts, getCompany(ctx, companyId));
  const ownerId = territories.find((t) => fitsTerritory(t.rules, f))?.ownerId ?? null;
  return ownerId === null ? null : (whoCovers(ctx, ownerId) ?? ownerId);
}

export interface TerritoryRecord {
  type: 'contact' | 'company';
  id: string;
  name: string;
  ownerId: string | null;
}

/** Every contact and company in use, with the facts territories look at. */
function* records(ctx: Ctx): Generator<TerritoryRecord & { facts: Facts }> {
  type R = Facts & { id: string; name: string; owner_id: string | null };
  const companies = ctx.db
    .prepare(
      `SELECT id, name, owner_id, country, region, postcode, industry, employees
       FROM companies WHERE archived_at IS NULL ORDER BY name, id`,
    )
    .all() as R[];
  for (const c of companies) {
    yield { type: 'company', id: c.id, name: c.name, ownerId: c.owner_id, facts: c };
  }
  const people = ctx.db
    .prepare(
      `SELECT c.id, coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
           c.email, c.phone) AS name, c.owner_id, c.country, c.region, c.postcode,
         co.country AS co_country, co.region AS co_region, co.postcode AS co_postcode,
         co.industry, co.employees
       FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
       WHERE c.archived_at IS NULL ORDER BY name, c.id`,
    )
    .all() as (R & Record<'co_country' | 'co_region' | 'co_postcode', string | null>)[];
  for (const p of people) {
    const facts = personFacts(
      { country: p.country, region: p.region, postcode: p.postcode },
      {
        country: p.co_country,
        region: p.co_region,
        postcode: p.co_postcode,
        industry: p.industry,
        employees: p.employees,
      },
    );
    yield { type: 'contact', id: p.id, name: p.name, ownerId: p.owner_id, facts };
  }
}

const SHOWN = 100;

/** Who fits a set of rules today, before the territory is saved. Changes nothing. */
export function previewTerritory(
  ctx: Ctx,
  rules: z.input<typeof rulesSchema>,
): { contacts: number; companies: number; sample: TerritoryRecord[] } {
  const v = parseInput(rulesSchema, rules, 'territory');
  const out = { contacts: 0, companies: 0, sample: [] as TerritoryRecord[] };
  for (const { facts, ...r } of records(ctx)) {
    if (!fitsTerritory(v, facts)) continue;
    out[r.type === 'contact' ? 'contacts' : 'companies'] += 1;
    if (out.sample.length < 20) out.sample.push(r);
  }
  return out;
}

export interface TerritoryChange extends TerritoryRecord {
  territory: string;
  newOwnerId: string;
}

function changesNeeded(ctx: Ctx, unownedOnly: boolean): TerritoryChange[] {
  const territories = active(ctx);
  const out: TerritoryChange[] = [];
  for (const { facts, ...r } of records(ctx)) {
    if (unownedOnly && r.ownerId !== null) continue;
    const t = territories.find((x) => fitsTerritory(x.rules, facts));
    if (t !== undefined && t.ownerId !== r.ownerId) {
      out.push({ ...r, territory: t.name, newOwnerId: t.ownerId });
    }
  }
  return out;
}

/** What using the territories on everyone already here would change. Changes nothing. */
export function previewReapply(
  ctx: Ctx,
  options: { unownedOnly?: boolean } = {},
): { total: number; changes: TerritoryChange[] } {
  const all = changesNeeded(ctx, options.unownedOnly === true);
  return { total: all.length, changes: all.slice(0, SHOWN) };
}

/** Makes the changes previewReapply showed; `expected` is the total it gave. */
export function reapplyTerritories(
  ctx: Ctx,
  options: { unownedOnly?: boolean; expected: number },
): { changed: number } {
  return ctx.db.transaction(() => {
    const all = changesNeeded(ctx, options.unownedOnly === true);
    if (all.length !== options.expected) {
      throw new SamError('CONFLICT', 'Something changed since you looked. Look at the list again.');
    }
    for (const c of all) {
      if (c.type === 'contact') updateContact(ctx, c.id, { ownerId: c.newOwnerId });
      else updateCompany(ctx, c.id, { ownerId: c.newOwnerId });
    }
    return { changed: all.length };
  })();
}

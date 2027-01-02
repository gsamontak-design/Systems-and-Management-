import { z } from 'zod';
import { getCompany, updateCompany, type Company } from '../crm/companies.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeCompanyName } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError } from '../errors.js';
import type { SiteCheckDeps } from '../marketing/siteCheck.js';
import { readCompanySite, type SiteFacts } from './ownSite.js';
import {
  hasHouseKey,
  REGISTER_NAMES,
  REGISTERS,
  registeredAs,
  registeredNamed,
  type Register,
  type Registered,
} from './registers.js';

/**
 * Missing details of a company, from open registers and its own website. What was found stands
 * next to what SAM has, with its source and date; only what a person takes over counts.
 */
export type FactSource = Register | 'website' | 'france' | 'map';
const SOURCE_NAMES: Record<FactSource, string> = {
  ...REGISTER_NAMES,
  website: 'Their own website',
  france: 'The French register',
  map: 'OpenStreetMap',
};

const KINDS = {
  name: 'Name',
  industry: 'Industry',
  address: 'Address',
  postcode: 'Postcode',
  region: 'Region',
  country: 'Country',
  phone: 'General phone',
  email: 'General email',
  number: 'Company number',
  lei: 'LEI (worldwide company number)',
  status: 'In the register as',
} as const;
export type FactKind = keyof typeof KINDS;
/** Details every company in SAM has a field for; the rest is kept with the facts. */
const FIELDS = ['name', 'industry', 'postcode', 'region', 'country'] as const;
const asField = (kind: FactKind) => FIELDS.find((f) => f === kind);

interface Row {
  id: string;
  kind: FactKind;
  value: string;
  source: FactSource;
  source_url: string;
  found_at: string;
  taken_value: string | null;
  taken_at: string | null;
}

export interface CompanyFact {
  id: string;
  kind: FactKind;
  label: string;
  value: string;
  source: string;
  sourceUrl: string;
  foundAt: string;
  /** What SAM has for this now. */
  has: string | null;
}
export interface CompanyFacts {
  found: CompanyFact[];
  /** Taken over earlier and shown with the company; its own fields are not repeated here. */
  kept: { id: string; label: string; value: string; source: string; at: string }[];
  /** Exactly what goes out when someone looks it up. */
  sends: { name: string; website: string | null };
  hasHouseKey: boolean;
}

const rowsOf = (ctx: Ctx, companyId: string) =>
  (ctx.db.prepare('SELECT * FROM company_facts WHERE company_id = ?').all(companyId) as Row[]).sort(
    (a, b) =>
      Object.keys(KINDS).indexOf(a.kind) - Object.keys(KINDS).indexOf(b.kind) ||
      a.source.localeCompare(b.source),
  );

export function companyFacts(ctx: Ctx, companyId: string): CompanyFacts {
  const company = getCompany(ctx, companyId);
  const rows = rowsOf(ctx, companyId);
  const taken = rows.filter((r) => r.taken_value !== null && asField(r.kind) === undefined);
  return {
    found: rows.map((r) => {
      const field = asField(r.kind);
      return {
        id: r.id,
        kind: r.kind,
        label: KINDS[r.kind],
        value: r.value,
        source: SOURCE_NAMES[r.source],
        sourceUrl: r.source_url,
        foundAt: r.found_at,
        has:
          field === undefined
            ? (taken.find((t) => t.kind === r.kind)?.taken_value ?? null)
            : company[field],
      };
    }),
    kept: taken.map((r) => ({
      id: r.id,
      label: KINDS[r.kind],
      value: r.taken_value ?? '',
      source: SOURCE_NAMES[r.source],
      at: r.taken_at ?? '',
    })),
    sends: { name: company.name, website: company.domain },
    hasHouseKey: hasHouseKey(ctx),
  };
}

/** Writes down what one source says now. What it no longer says goes, unless it was taken over. */
export function saveFacts(
  ctx: Ctx,
  companyId: string,
  source: FactSource,
  url: string,
  facts: Partial<Record<FactKind, string | null | undefined>>,
): void {
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'DELETE FROM company_facts WHERE company_id = ? AND source = ? AND taken_value IS NULL',
      )
      .run(companyId, source);
    const save = ctx.db.prepare(
      `INSERT INTO company_facts (id, company_id, kind, value, source, source_url, found_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (company_id, kind, source) DO UPDATE SET
         value = excluded.value, source_url = excluded.source_url, found_at = excluded.found_at`,
    );
    for (const [kind, value] of Object.entries(facts)) {
      if (typeof value === 'string' && value !== '') {
        save.run(ctx.newId(), companyId, kind, value, source, url, at);
      }
    }
  })();
}

const registerFacts = (r: Registered): Partial<Record<FactKind, string | null>> => ({
  name: r.name,
  industry: r.industry,
  address: r.address,
  postcode: r.postcode,
  region: r.region,
  country: r.country,
  number: r.number,
  lei: r.source === 'gleif' ? r.id : null,
  status: r.status,
});
export const saveRegistered = (ctx: Ctx, companyId: string, r: Registered) => {
  saveFacts(ctx, companyId, r.source, r.url, registerFacts(r));
};
export const saveSiteFacts = (ctx: Ctx, companyId: string, url: string, facts: SiteFacts) => {
  saveFacts(ctx, companyId, 'website', url, facts);
};

/** The number a register knows this company by, once someone looked it up there. */
export function registerId(ctx: Ctx, companyId: string, source: Register): string | null {
  const kind = source === 'gleif' ? 'lei' : 'number';
  const row = rowsOf(ctx, companyId).find((r) => r.source === source && r.kind === kind);
  return row?.value ?? null;
}

const lookSchema = z
  .object({
    id: z.string().min(1),
    /** Where to look; each only after the person saw what goes there. */
    in: z.array(z.enum([...REGISTERS, 'website'])).min(1, 'choose where to look'),
    /** Which of several entries in a register it is. */
    pick: z
      .object({ source: z.enum(REGISTERS), id: z.string().max(40) })
      .strict()
      .optional(),
  })
  .strict();

export interface LookedUp {
  /** Entries a register has under a like name, when it isn't clear which is the one. */
  choose: Registered[];
  /** What could not be found or opened, in plain words. */
  notes: string[];
}

async function lookIn(
  ctx: Ctx,
  company: Company,
  source: Register,
  picked: string | undefined,
  deps: SiteCheckDeps,
  out: LookedUp,
): Promise<void> {
  const known = picked ?? registerId(ctx, company.id, source);
  let one: Registered | null = null;
  if (known !== null) one = await registeredAs(ctx, source, known, deps);
  if (one === null) {
    const like = await registeredNamed(ctx, source, company.name, deps);
    const name = normalizeCompanyName(company.name);
    const same = like.filter((r) => r.active && normalizeCompanyName(r.name) === name);
    if (same.length !== 1 || same[0] === undefined) {
      if (like.length > 0) out.choose.push(...like);
      else out.notes.push(`${REGISTER_NAMES[source]} has no company with a name like this.`);
      return;
    }
    // The search leaves details out, such as what the company does.
    one = (await registeredAs(ctx, source, same[0].id, deps)) ?? same[0];
  }
  saveRegistered(ctx, company.id, one);
}

/** Looks a company up. One place that does not answer never stops the others. */
export async function lookUpCompany(
  ctx: Ctx,
  input: unknown,
  deps: SiteCheckDeps = {},
): Promise<LookedUp> {
  const v = parseInput(lookSchema, input, 'lookup');
  const company = getCompany(ctx, v.id);
  const out: LookedUp = { choose: [], notes: [] };
  for (const source of new Set(v.in)) {
    try {
      if (source !== 'website') {
        const picked = v.pick?.source === source ? v.pick.id : undefined;
        await lookIn(ctx, company, source, picked, deps, out);
      } else if (company.domain === null) {
        out.notes.push('SAM does not know their website. Add its address under Edit first.');
      } else {
        const site = await readCompanySite(company.domain, deps);
        saveSiteFacts(ctx, company.id, site.url, site.facts);
        if (Object.keys(site.facts).length === 0) {
          out.notes.push(
            'Their website does not give company details in a way SAM can be sure of.',
          );
        }
      }
    } catch (error) {
      if (!isSamError(error)) throw error;
      out.notes.push(`${SOURCE_NAMES[source]}: ${error.message}.`);
    }
  }
  return out;
}

const takeSchema = z
  .object({ id: z.string().min(1), facts: z.array(z.string().min(1)).min(1, 'tick at least one') })
  .strict();

/** Takes the ticked facts over into the company. Of two for the same detail, only one can be. */
export function takeCompanyFacts(ctx: Ctx, input: unknown): CompanyFacts {
  const v = parseInput(takeSchema, input, 'choice');
  const rows = rowsOf(ctx, v.id);
  const picked = v.facts.map((id) => {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) throw notFound('Company detail', id);
    return row;
  });
  parseInput(
    z.array(z.string()).refine((k) => new Set(k).size === k.length, 'tick one of each detail'),
    picked.map((r) => r.kind),
    'choice',
  );
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    const patch = Object.fromEntries(
      picked.flatMap((r) => (asField(r.kind) === undefined ? [] : [[r.kind, r.value]])),
    );
    if (Object.keys(patch).length > 0) updateCompany(ctx, v.id, patch);
    for (const r of picked) {
      ctx.db
        .prepare(
          'UPDATE company_facts SET taken_value = NULL, taken_at = NULL WHERE company_id = ? AND kind = ?',
        )
        .run(v.id, r.kind);
      ctx.db
        .prepare('UPDATE company_facts SET taken_value = value, taken_at = ? WHERE id = ?')
        .run(at, r.id);
    }
  })();
  return companyFacts(ctx, v.id);
}

/** Forgets one detail that was taken over by mistake. */
export function dropCompanyFact(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM company_facts WHERE id = ?').run(id).changes === 0) {
    throw notFound('Company detail', id);
  }
}

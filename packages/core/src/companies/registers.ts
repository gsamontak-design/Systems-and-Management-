import { z } from 'zod';
import { askService } from '../ai/webLookup.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import type { PublicFetchDeps } from '../security/publicFetch.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { KINDS_OF_BUSINESS } from './kinds.js';
import { countryText } from './ownSite.js';

/**
 * Two open registers of companies. GLEIF (the whole world, no key) knows companies that have a
 * "legal entity identifier", mostly larger ones. Companies House knows every UK company; it is
 * free with a key of the business's own account. Neither is asked about a company's people.
 */
export const REGISTERS = ['gleif', 'companies_house'] as const;
export type Register = (typeof REGISTERS)[number];
export const REGISTER_NAMES: Record<Register, string> = {
  gleif: 'GLEIF',
  companies_house: 'Companies House',
};

const GLEIF = 'https://api.gleif.org/api/v1/lei-records';
const HOUSE = 'https://api.company-information.service.gov.uk';
const HOUSE_PAGES = 'https://find-and-update.company-information.service.gov.uk/company';
const HOUSE_KEY = 'app:companies-house';

/** One company as a register has it. */
export interface Registered {
  source: Register;
  /** Its number there: the LEI, or the UK company number. */
  id: string;
  name: string;
  /** Whether it is still going, as the register says it. */
  active: boolean;
  status: string;
  /** The number in its own country's register. */
  number: string | null;
  address: string | null;
  postcode: string | null;
  region: string | null;
  country: string | null;
  industry: string | null;
  url: string;
}

const text = z.string().nullish();
const joined = (parts: (string | null | undefined)[]) =>
  parts
    .map((p) => p?.trim() ?? '')
    .filter((p) => p !== '')
    .join(', ')
    .slice(0, 300) || null;
const short = (raw: string | null | undefined, max: number) => {
  const given = raw?.trim().slice(0, max);
  return given === undefined || given === '' ? null : given;
};
const said = (raw: string) =>
  raw
    .replace(/[_-]/g, ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

/** Asks a register; null when it has nothing under that. An answer it can't read says so. */
async function ask<S extends z.ZodType>(
  url: URL,
  schema: S,
  headers: Record<string, string>,
  deps: PublicFetchDeps,
): Promise<z.output<S> | null> {
  let answer: unknown;
  try {
    answer = await askService(url, headers, deps);
  } catch (error) {
    if (isSamError(error) && error.details?.status === 404) return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const read = schema.safeParse(answer);
  if (!read.success) {
    throw new SamError('CONFLICT', `${url.hostname} sent an answer SAM can’t read`);
  }
  return read.data;
}

// ---- GLEIF ----
const leiRecord = z.object({
  id: z.string(),
  attributes: z.object({
    entity: z.object({
      legalName: z.object({ name: z.string().min(1) }),
      legalAddress: z.object({
        addressLines: z.array(z.string()).nullish(),
        city: text,
        country: text,
        postalCode: text,
      }),
      registeredAs: text,
      status: text,
      category: text,
    }),
  }),
});

function fromLei(r: z.output<typeof leiRecord>): Registered[] {
  const e = r.attributes.entity;
  // One person trading in their own name is a private person here.
  if (e.category === 'SOLE_PROPRIETOR' || !/^[A-Z0-9]{20}$/.test(r.id)) return [];
  const a = e.legalAddress;
  return [
    {
      source: 'gleif',
      id: r.id,
      name: e.legalName.name.slice(0, 200),
      active: e.status === 'ACTIVE',
      status: said(e.status ?? 'unknown'),
      number: short(e.registeredAs, 60),
      address: joined([...(a.addressLines ?? []), a.city]),
      postcode: short(a.postalCode, 20),
      region: null,
      country: countryText(a.country ?? undefined) ?? null,
      industry: null,
      url: `https://search.gleif.org/#/record/${r.id}`,
    },
  ];
}

// ---- Companies House ----
const houseAddress = z
  .object({
    premises: text,
    address_line_1: text,
    address_line_2: text,
    locality: text,
    region: text,
    postal_code: text,
    country: text,
  })
  .nullish();
const houseCompany = z.object({
  company_name: z.string().min(1),
  company_number: z.string().regex(/^[A-Z0-9]{6,10}$/i),
  company_status: text,
  registered_office_address: houseAddress,
  sic_codes: z.array(z.string()).nullish(),
});

function fromHouse(c: z.output<typeof houseCompany>): Registered {
  const a = c.registered_office_address;
  return {
    source: 'companies_house',
    id: c.company_number,
    name: c.company_name.slice(0, 200),
    active: c.company_status === 'active',
    status: said(c.company_status ?? 'unknown'),
    number: c.company_number,
    address: joined([
      [a?.premises, a?.address_line_1].filter(Boolean).join(' '),
      a?.address_line_2,
      a?.locality,
    ]),
    postcode: short(a?.postal_code, 20),
    region: short(a?.region, 100),
    // England, Scotland and Wales: records in SAM name the whole country.
    country: 'United Kingdom',
    industry: (c.sic_codes ?? []).map((s) => KINDS_OF_BUSINESS[s]).find(Boolean) ?? null,
    url: `${HOUSE_PAGES}/${c.company_number}`,
  };
}

export const hasHouseKey = (ctx: Ctx): boolean => readSecret(ctx, HOUSE_KEY) !== null;

/** Keeps the business's own key for Companies House, or forgets it when empty. */
export function saveHouseKey(ctx: Ctx, key: unknown): { hasKey: boolean } {
  const v = parseInput(
    z
      .string()
      .trim()
      .regex(/^([\w-]{20,100})?$/, 'must be the API key Companies House shows'),
    key,
    'key',
  );
  if (v === '') ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(HOUSE_KEY);
  else saveSecret(ctx, HOUSE_KEY, v);
  return { hasKey: v !== '' };
}

function house<S extends z.ZodType>(ctx: Ctx, path: string, schema: S, deps: PublicFetchDeps) {
  const key = readSecret(ctx, HOUSE_KEY);
  if (key === null) {
    throw new SamError('CONFLICT', 'Add your own free key for Companies House first');
  }
  // The key is the user name; there is no password.
  const Authorization = `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
  return ask(new URL(path, HOUSE), schema, { Authorization }, deps);
}

/** One company by its number in the register, or null when it is not there. */
export async function registeredAs(
  ctx: Ctx,
  source: Register,
  id: string,
  deps: PublicFetchDeps = {},
): Promise<Registered | null> {
  if (source === 'gleif') {
    const url = new URL(`${GLEIF}/${encodeURIComponent(id)}`);
    const found = await ask(url, z.object({ data: leiRecord }), {}, deps);
    return found === null ? null : (fromLei(found.data)[0] ?? null);
  }
  const found = await house(ctx, `/company/${encodeURIComponent(id)}`, houseCompany, deps);
  return found === null ? null : fromHouse(found);
}

const leiList = z.object({ data: z.array(leiRecord) });
const houseSearch = z.object({
  items: z
    .array(
      z.object({
        title: z.string().min(1),
        company_number: z.string(),
        company_status: text,
        address: houseAddress,
      }),
    )
    .nullish(),
});

/** Companies whose name is like this one. Only the name goes out. */
export async function registeredNamed(
  ctx: Ctx,
  source: Register,
  name: string,
  deps: PublicFetchDeps = {},
): Promise<Registered[]> {
  if (source === 'gleif') {
    const url = new URL(GLEIF);
    url.search = new URLSearchParams({
      'filter[entity.legalName]': name,
      'page[size]': '5',
    }).toString();
    return ((await ask(url, leiList, {}, deps))?.data ?? []).flatMap(fromLei);
  }
  const query = new URLSearchParams({ q: name, items_per_page: '5' });
  const found = await house(ctx, `/search/companies?${query.toString()}`, houseSearch, deps);
  return (found?.items ?? []).map((i) =>
    fromHouse({
      company_name: i.title,
      company_number: i.company_number,
      company_status: i.company_status,
      registered_office_address: i.address,
      sic_codes: [],
    }),
  );
}

export const MOST_FOUND = 50;

/** UK companies still going, by kind of business, place and words in the name. */
export async function searchHouse(
  ctx: Ctx,
  by: { kind?: string | undefined; town?: string | undefined; words?: string | undefined },
  deps: PublicFetchDeps = {},
): Promise<Registered[]> {
  const query = new URLSearchParams({
    ...(by.kind === undefined ? {} : { sic_codes: by.kind }),
    ...(by.town === undefined ? {} : { location: by.town }),
    ...(by.words === undefined ? {} : { company_name_includes: by.words }),
    company_status: 'active',
    size: String(MOST_FOUND),
  });
  const found = await house(
    ctx,
    `/advanced-search/companies?${query.toString()}`,
    z.object({ items: z.array(houseCompany).nullish() }),
    deps,
  );
  return (found?.items ?? []).map(fromHouse);
}

const FILED: Record<string, string> = {
  accounts: 'its yearly accounts',
  address: 'a change of address',
  capital: 'a change in its shares',
  'change-of-name': 'a change of name',
  'confirmation-statement': 'its yearly confirmation',
  gazette: 'a notice about closing it down',
  dissolution: 'papers about closing it down',
  incorporation: 'its founding papers',
  insolvency: 'papers about insolvency',
  mortgage: 'a loan or mortgage',
  officers: 'a change of directors',
  'persons-with-significant-control': 'a change in who controls it',
  resolution: 'a decision of its shareholders',
};
const filings = z.object({
  items: z.array(z.object({ transaction_id: z.string(), category: text, date: text })).nullish(),
});

/** The newest papers a UK company sent in, by kind. Who they are about is left out. */
export async function latestFilings(
  ctx: Ctx,
  id: string,
  deps: PublicFetchDeps = {},
): Promise<{ id: string; what: string; on: string | null; url: string }[]> {
  const path = `/company/${encodeURIComponent(id)}/filing-history?items_per_page=10`;
  const found = await house(ctx, path, filings, deps);
  return (found?.items ?? []).map((f) => ({
    id: f.transaction_id,
    what: FILED[f.category ?? ''] ?? 'a document',
    on: /^\d{4}-\d{2}-\d{2}$/.test(f.date ?? '') ? (f.date ?? null) : null,
    url: `${HOUSE_PAGES}/${id}/filing-history`,
  }));
}

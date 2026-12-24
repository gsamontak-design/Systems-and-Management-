import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { isErasedAddress } from '../channels/consent.js';
import { parseCsv } from '../util/csv.js';
import {
  createCompany,
  findCompanyByDomain,
  updateCompany,
  type CompanyPatch,
} from './companies.js';
import {
  createContact,
  findContactByEmail,
  LIFECYCLE_STAGES,
  updateContact,
  type ContactPatch,
  type LifecycleStage,
} from './contacts.js';
import { hot, type Ctx } from './context.js';
import { listCustomFields, type CustomFieldDef } from './customFields.js';
import { createDeal, type DealInput } from './deals.js';
import { normalizeEmail } from './normalize.js';
import { ensureDefaultPipeline, listPipelines } from './pipelines.js';
import { setPlace, type Placed } from './places.js';
import { parseInput } from './validation.js';

export const IMPORT_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'fullName',
  'phone',
  'company',
  'companyDomain',
  'lifecycleStage',
  'source',
  'country',
  'region',
  'postcode',
  'latitude',
  'longitude',
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
export const COMPANY_IMPORT_FIELDS = [
  'name',
  'domain',
  'industry',
  'parent',
  'owner',
  'country',
  'region',
  'postcode',
  'latitude',
  'longitude',
  'employees',
] as const;
export type CompanyImportField = (typeof COMPANY_IMPORT_FIELDS)[number];
export const DEAL_IMPORT_FIELDS = [
  'name',
  'amount',
  'currency',
  'pipeline',
  'stage',
  'closeDate',
  'contactEmail',
  'company',
  'owner',
] as const;
export type DealImportField = (typeof DEAL_IMPORT_FIELDS)[number];
/** What a file holds. */
export const IMPORT_KINDS = ['contacts', 'companies', 'deals'] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];
/** Where a CSV column goes: a field of the kind imported, `custom.<key>`, or `ignore`. */
export type ImportTarget =
  ImportField | CompanyImportField | DealImportField | `custom.${string}` | 'ignore';

const PLACE_SYNONYMS = {
  country: ['country', 'countrycode', 'nation'],
  region: ['region', 'state', 'county', 'province', 'stateprovince'],
  postcode: ['postcode', 'postalcode', 'zip', 'zipcode'],
  latitude: ['latitude', 'lat'],
  longitude: ['longitude', 'long', 'lng', 'lon'],
};

const SYNONYMS: Record<ImportField, string[]> = {
  ...PLACE_SYNONYMS,
  // The last ones are the columns of Google Contacts and Calendly.
  email: [
    'email',
    'emailaddress',
    'mail',
    'workemail',
    'businessemail',
    'email1value',
    'inviteeemail',
  ],
  firstName: ['firstname', 'givenname', 'first', 'fname', 'forename', 'inviteefirstname'],
  lastName: ['lastname', 'surname', 'familyname', 'last', 'lname', 'inviteelastname'],
  fullName: ['name', 'fullname', 'contactname', 'contact'],
  phone: [
    'phone',
    'phonenumber',
    'mobile',
    'mobilephone',
    'cell',
    'cellphone',
    'tel',
    'telephone',
    'phone1value',
  ],
  company: [
    'company',
    'companyname',
    'organization',
    'organisation',
    'org',
    'account',
    'business',
    'organizationname',
  ],
  companyDomain: ['website', 'companywebsite', 'domain', 'companydomain', 'url', 'web'],
  lifecycleStage: ['lifecyclestage', 'lifecycle', 'stage'],
  source: ['source', 'leadsource', 'origin', 'channel'],
};

const COMPANY_SYNONYMS: Record<CompanyImportField, string[]> = {
  ...PLACE_SYNONYMS,
  employees: [
    'employees',
    'numberofemployees',
    'employeecount',
    'headcount',
    'size',
    'companysize',
  ],
  name: ['name', 'company', 'companyname', 'organization', 'organisation', 'account', 'business'],
  domain: ['domain', 'website', 'companywebsite', 'companydomain', 'url', 'web'],
  industry: ['industry', 'sector', 'type'],
  parent: ['parent', 'parentcompany', 'headoffice', 'group', 'partof'],
  owner: ['owner', 'accountowner', 'companyowner', 'salesrep', 'rep'],
};

const DEAL_SYNONYMS: Record<DealImportField, string[]> = {
  name: ['name', 'deal', 'dealname', 'opportunity', 'opportunityname', 'title'],
  amount: ['amount', 'value', 'dealvalue', 'dealamount', 'price', 'total'],
  currency: ['currency', 'currencycode'],
  pipeline: ['pipeline', 'pipelinename'],
  stage: ['stage', 'dealstage', 'pipelinestage', 'status'],
  closeDate: ['closedate', 'expectedclosedate', 'closingdate', 'expectedclose', 'close'],
  contactEmail: ['email', 'contactemail', 'emailaddress', 'contact'],
  company: ['company', 'companyname', 'organization', 'organisation', 'account', 'website'],
  owner: ['owner', 'dealowner', 'salesrep', 'rep'],
};

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Guesses where each column goes from its header. Unknown headers are ignored. */
export function suggestMapping(
  headers: readonly string[],
  customKeys: readonly string[] = [],
  kind: ImportKind = 'contacts',
): Record<string, ImportTarget> {
  const { fields, synonyms } = SPECS[kind];
  const mapping: Record<string, ImportTarget> = {};
  const used = new Set<ImportTarget>();
  for (const header of headers) {
    const key = squash(header);
    const field = fields.find((f) => synonyms[f]?.includes(key));
    const custom = customKeys.find((k) => squash(k) === key);
    let target: ImportTarget = 'ignore';
    if (field !== undefined) target = field as ImportTarget;
    else if (custom !== undefined) target = `custom.${custom}`;
    if (target !== 'ignore' && used.has(target)) target = 'ignore';
    used.add(target);
    mapping[header] = target;
  }
  return mapping;
}

const optionsSchema = z
  .object({
    mapping: z.record(z.string(), z.string()).optional(),
    mode: z.enum(['create', 'upsert']).optional(),
    dryRun: z.boolean().optional(),
    source: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export type ImportOptions = z.input<typeof optionsSchema>;

export interface ImportReport {
  rows: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  companiesCreated: number;
  dryRun: boolean;
  /** `line` is the line number in the file, counting the header as line 1. */
  errors: { line: number; message: string }[];
}

class DryRunRollback extends Error {
  constructor(readonly report: ImportReport) {
    super('dry run');
  }
}

const TRUE = new Set(['true', 'yes', 'y', '1']);
const FALSE = new Set(['false', 'no', 'n', '0']);

function coerceCustom(def: CustomFieldDef, raw: string): unknown {
  switch (def.type) {
    case 'number':
      return /^-?\d+(\.\d+)?$/.test(raw.replace(/,/g, '')) ? Number(raw.replace(/,/g, '')) : raw;
    case 'boolean': {
      const v = raw.toLowerCase();
      return TRUE.has(v) ? true : FALSE.has(v) ? false : raw;
    }
    case 'select':
      return def.options.find((o) => o.toLowerCase() === raw.toLowerCase()) ?? raw;
    default:
      return raw;
  }
}

function toStage(raw: string): LifecycleStage {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const aliases: Record<string, LifecycleStage> = {
    mql: 'marketing_qualified',
    sql: 'sales_qualified',
  };
  const stage = aliases[key] ?? LIFECYCLE_STAGES.find((s) => s === key);
  if (stage === undefined) {
    throw new SamError('VALIDATION', `unknown lifecycle stage "${raw}"`);
  }
  return stage;
}

function splitName(full: string): { firstName: string; lastName: string | null } {
  const parts = full.trim().split(/\s+/);
  const first = parts.shift() ?? '';
  return { firstName: first, lastName: parts.length > 0 ? parts.join(' ') : null };
}

/** A live company with this name, ignoring case; the oldest when there are several. */
export function findCompanyByName(ctx: Ctx, name: string): string | null {
  const byName = hot(
    ctx,
    'SELECT id FROM companies WHERE lower(name) = lower(?) AND archived_at IS NULL ORDER BY id',
  ).get(name) as { id: string } | undefined;
  return byName?.id ?? null;
}

function resolveCompany(
  ctx: Ctx,
  name: string | undefined,
  domain: string | undefined,
  counter: { created: number },
): string | undefined {
  if (domain !== undefined) {
    const found = findCompanyByDomain(ctx, domain);
    if (found !== null) return found.id;
    counter.created++;
    return createCompany(ctx, { name: name ?? domain, domain }).id;
  }
  if (name === undefined) return undefined;
  const byName = findCompanyByName(ctx, name);
  if (byName !== null) return byName;
  counter.created++;
  return createCompany(ctx, { name }).id;
}

/** An existing company named by its website or its name. A row naming an unknown one fails. */
function companyOrThrow(ctx: Ctx, raw: string): string {
  const id = findCompanyByDomain(ctx, raw)?.id ?? findCompanyByName(ctx, raw);
  if (id === null) throw new SamError('VALIDATION', `no company called "${raw}"`);
  return id;
}

/** A team member who can sign in, by email or name. */
function ownerOrThrow(ctx: Ctx, raw: string): string {
  const row = ctx.db
    .prepare(
      `SELECT id FROM users WHERE disabled_at IS NULL
         AND (lower(email) = lower(?) OR lower(name) = lower(?)) ORDER BY id`,
    )
    .get(raw, raw) as { id: string } | undefined;
  if (row === undefined) throw new SamError('VALIDATION', `no one on the team called "${raw}"`);
  return row.id;
}

/** Where they are, from the columns that have it. */
function placeOf(values: Values): Pick<CompanyPatch, 'country' | 'region' | 'postcode'> {
  const out: Pick<CompanyPatch, 'country' | 'region' | 'postcode'> = {};
  for (const k of ['country', 'region', 'postcode'] as const) {
    if (values[k] !== undefined) out[k] = values[k];
  }
  return out;
}

/** Puts them on the map when the row says where they are. */
function placeOnMap(ctx: Ctx, type: Placed, id: string, values: Values): void {
  if (values.latitude === undefined && values.longitude === undefined) return;
  if (values.latitude === undefined || values.longitude === undefined) {
    throw new SamError('VALIDATION', 'a place needs both a latitude and a longitude');
  }
  setPlace(ctx, { type, id, text: `${values.latitude}, ${values.longitude}` }, 'import');
}

type ParsedOptions = z.output<typeof optionsSchema>;
type Values = Partial<Record<string, string>>;
type Outcome = 'created' | 'updated' | 'skipped';

interface ImportSpec {
  objectType: 'contact' | 'company' | 'deal';
  fields: readonly string[];
  synonyms: Partial<Record<string, string[]>>;
  /** At least one of these must be mapped, or the file can't be imported. */
  needs: readonly string[];
  needsMessage: string;
  row: (
    ctx: Ctx,
    values: Values,
    custom: Record<string, unknown>,
    opts: ParsedOptions,
    companies: { created: number },
  ) => Outcome;
}

function validateMapping(
  mapping: Record<string, string>,
  headers: readonly string[],
  customDefs: Map<string, CustomFieldDef>,
  spec: ImportSpec,
): Record<string, ImportTarget> {
  const out: Record<string, ImportTarget> = {};
  const seen = new Set<string>();
  for (const [header, target] of Object.entries(mapping)) {
    if (!headers.includes(header)) {
      throw new SamError(
        'VALIDATION',
        `Mapping names a column that is not in the file: "${header}"`,
      );
    }
    const isField = spec.fields.includes(target);
    const isCustom = target.startsWith('custom.') && customDefs.has(target.slice(7));
    if (!isField && !isCustom && target !== 'ignore') {
      throw new SamError('VALIDATION', `Column "${header}" maps to an unknown field "${target}"`);
    }
    if (target !== 'ignore' && seen.has(target)) {
      throw new SamError('VALIDATION', `Two columns map to "${target}"`);
    }
    seen.add(target);
    out[header] = target as ImportTarget;
  }
  const targets = new Set<string>(Object.values(out));
  if (!spec.needs.some((t) => targets.has(t))) {
    throw new SamError('VALIDATION', spec.needsMessage);
  }
  return out;
}

function importContactRow(
  ctx: Ctx,
  values: Values,
  custom: Record<string, unknown>,
  opts: ParsedOptions,
  companies: { created: number },
): Outcome {
  const patch: ContactPatch = placeOf(values);
  if (values.fullName !== undefined) {
    const { firstName, lastName } = splitName(values.fullName);
    patch.firstName = firstName;
    if (lastName !== null) patch.lastName = lastName;
  }
  if (values.firstName !== undefined) patch.firstName = values.firstName;
  if (values.lastName !== undefined) patch.lastName = values.lastName;
  if (values.email !== undefined) patch.email = values.email;
  if (values.phone !== undefined) patch.phone = values.phone;
  if (values.lifecycleStage !== undefined) patch.lifecycleStage = toStage(values.lifecycleStage);
  if (values.source !== undefined) patch.source = values.source;
  if (Object.keys(custom).length > 0) patch.custom = custom;

  const email = values.email === undefined ? null : normalizeEmail(values.email);
  const existing = email === null ? null : findContactByEmail(ctx, email);
  if (existing !== null && opts.mode === 'create') return 'skipped';
  if (
    existing === null &&
    ((values.email !== undefined && isErasedAddress(ctx, 'email', values.email)) ||
      (values.phone !== undefined && isErasedAddress(ctx, 'sms', values.phone)))
  ) {
    throw new SamError(
      'CONFLICT',
      'This person asked for their data to be erased, so they are not added again',
    );
  }
  const companyId = resolveCompany(ctx, values.company, values.companyDomain, companies);
  if (companyId !== undefined) patch.companyId = companyId;
  if (existing !== null) {
    // Found by another of their addresses: that must not change which one is the main.
    delete patch.email;
    updateContact(ctx, existing.id, patch);
    placeOnMap(ctx, 'contact', existing.id, values);
    return 'updated';
  }
  const made = createContact(ctx, { source: opts.source ?? 'csv import', ...patch });
  placeOnMap(ctx, 'contact', made.id, values);
  return 'created';
}

/** A row whose website or name matches a company fills that company in instead of adding one. */
function importCompanyRow(
  ctx: Ctx,
  values: Values,
  custom: Record<string, unknown>,
  opts: ParsedOptions,
): Outcome {
  const name = values.name ?? values.domain;
  if (name === undefined) throw new SamError('VALIDATION', 'a company needs a name or website');
  const patch: CompanyPatch = placeOf(values);
  if (values.employees !== undefined) patch.employees = toCount(values.employees);
  if (values.name !== undefined) patch.name = values.name;
  if (values.domain !== undefined) patch.domain = values.domain;
  if (values.industry !== undefined) patch.industry = values.industry;
  if (values.parent !== undefined) patch.parentId = companyOrThrow(ctx, values.parent);
  if (values.owner !== undefined) patch.ownerId = ownerOrThrow(ctx, values.owner);
  if (Object.keys(custom).length > 0) patch.custom = custom;
  const existing =
    (values.domain === undefined ? undefined : findCompanyByDomain(ctx, values.domain)?.id) ??
    (values.name === undefined ? null : findCompanyByName(ctx, values.name));
  if (existing !== null && opts.mode === 'create') return 'skipped';
  if (existing !== null) {
    updateCompany(ctx, existing, patch);
    placeOnMap(ctx, 'company', existing, values);
    return 'updated';
  }
  const made = createCompany(ctx, { ...patch, name });
  placeOnMap(ctx, 'company', made.id, values);
  return 'created';
}

function toCount(raw: string): number {
  const clean = raw.replace(/[\s,]/g, '');
  if (!/^\d+$/.test(clean)) throw new SamError('VALIDATION', `"${raw}" is not a number of people`);
  return Number(clean);
}

/** Money as people type it: "1,250.50", "$900", "EUR 75". */
function toAmount(raw: string): number {
  const clean = raw.replace(/[\s,]/g, '').replace(/^[^\d.-]+/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) {
    throw new SamError('VALIDATION', `"${raw}" is not an amount`);
  }
  return Number(clean);
}

function toDate(raw: string): string {
  if (!/^\d{4}-\d{2}-\d{2}($|T)/.test(raw)) {
    throw new SamError('VALIDATION', `"${raw}" is not a date like 2026-03-31`);
  }
  return raw.slice(0, 10);
}

/** The pipeline and stage named in a row. Names that match nothing fail the row. */
function placeDeal(
  ctx: Ctx,
  pipelineName: string | undefined,
  stageName: string | undefined,
): { pipelineId?: string; stageId?: string } {
  if (pipelineName === undefined && stageName === undefined) return {};
  ensureDefaultPipeline(ctx);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const pipelines = listPipelines(ctx).filter(
    (p) => pipelineName === undefined || same(p.name, pipelineName),
  );
  const pipeline = pipelines[0];
  if (pipeline === undefined) {
    throw new SamError('VALIDATION', `no pipeline called "${pipelineName ?? ''}"`);
  }
  if (stageName === undefined) return { pipelineId: pipeline.id };
  const stages = pipelines.flatMap((p) => p.stages.filter((st) => same(st.name, stageName)));
  const stage = stages[0];
  if (stage === undefined) {
    const where = pipelineName === undefined ? '' : ` in the "${pipeline.name}" pipeline`;
    throw new SamError('VALIDATION', `no stage called "${stageName}"${where}`);
  }
  if (stages.length > 1) {
    throw new SamError(
      'VALIDATION',
      `more than one pipeline has a stage called "${stageName}": add a Pipeline column`,
    );
  }
  return { pipelineId: stage.pipelineId, stageId: stage.id };
}

/** Every row is a new deal. Contacts, companies, pipelines and stages must already exist. */
function importDealRow(ctx: Ctx, values: Values, custom: Record<string, unknown>): Outcome {
  if (values.name === undefined) throw new SamError('VALIDATION', 'a deal needs a name');
  const input: DealInput = { name: values.name, ...placeDeal(ctx, values.pipeline, values.stage) };
  if (values.amount !== undefined) input.amount = toAmount(values.amount);
  if (values.currency !== undefined) input.currency = values.currency;
  if (values.closeDate !== undefined) input.closeDate = toDate(values.closeDate);
  if (values.contactEmail !== undefined) {
    const contact = findContactByEmail(ctx, values.contactEmail);
    if (contact === null) {
      throw new SamError('VALIDATION', `no contact with email "${values.contactEmail}"`);
    }
    input.contactId = contact.id;
  }
  if (values.company !== undefined) input.companyId = companyOrThrow(ctx, values.company);
  if (values.owner !== undefined) input.ownerId = ownerOrThrow(ctx, values.owner);
  if (Object.keys(custom).length > 0) input.custom = custom;
  createDeal(ctx, input);
  return 'created';
}

const SPECS: Record<ImportKind, ImportSpec> = {
  contacts: {
    objectType: 'contact',
    fields: IMPORT_FIELDS,
    synonyms: SYNONYMS,
    needs: ['email', 'phone', 'firstName', 'lastName', 'fullName'],
    needsMessage: 'Map at least one of: email, phone, first name, last name or full name',
    row: importContactRow,
  },
  companies: {
    objectType: 'company',
    fields: COMPANY_IMPORT_FIELDS,
    synonyms: COMPANY_SYNONYMS,
    needs: ['name', 'domain'],
    needsMessage: 'Map a column to the company name or website',
    row: importCompanyRow,
  },
  deals: {
    objectType: 'deal',
    fields: DEAL_IMPORT_FIELDS,
    synonyms: DEAL_SYNONYMS,
    needs: ['name'],
    needsMessage: 'Map a column to the deal name',
    row: importDealRow,
  },
};

/** The custom fields a file can fill in: calculated ones work themselves out. */
const typedFields = (ctx: Ctx, kind: ImportKind) =>
  listCustomFields(ctx, SPECS[kind].objectType).filter((f) => f.formula === null);

/** The custom fields a kind of record can have, for matching and mapping columns. */
export function importCustomFields(ctx: Ctx, kind: ImportKind): string[] {
  return typedFields(ctx, kind).map((f) => f.key);
}

function runImport(ctx: Ctx, csv: string, options: ImportOptions, kind: ImportKind): ImportReport {
  const spec = SPECS[kind];
  const opts = parseInput(optionsSchema, options, 'import options');
  const [headerRow, ...dataRows] = parseCsv(csv);
  const headers = (headerRow ?? []).map((h) => h.trim());
  const customDefs = new Map(typedFields(ctx, kind).map((d) => [d.key, d]));
  const mapping = validateMapping(
    opts.mapping ?? suggestMapping(headers, [...customDefs.keys()], kind),
    headers,
    customDefs,
    spec,
  );
  const report: ImportReport = {
    rows: dataRows.length,
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    companiesCreated: 0,
    dryRun: opts.dryRun === true,
    errors: [],
  };
  const companies = { created: 0 };

  const importRow = (cells: string[]): Outcome => {
    const values: Values = {};
    const custom: Record<string, unknown> = {};
    headers.forEach((header, col) => {
      const target = mapping[header] ?? 'ignore';
      const value = (cells[col] ?? '').trim();
      if (target === 'ignore' || value === '') return;
      if (target.startsWith('custom.')) {
        const def = customDefs.get(target.slice(7));
        if (def !== undefined) custom[def.key] = coerceCustom(def, value);
      } else {
        values[target] = value;
      }
    });
    return spec.row({ ...ctx, importing: true }, values, custom, opts, companies);
  };

  const run = ctx.db.transaction(() => {
    dataRows.forEach((cells, index) => {
      const line = index + 2;
      if (cells.every((c) => c.trim() === '')) {
        report.skipped++;
        return;
      }
      try {
        const outcome = ctx.db.transaction(() => importRow(cells))();
        report[outcome]++;
      } catch (error) {
        if (!isSamError(error)) throw error;
        report.failed++;
        report.errors.push({ line, message: error.message });
      }
    });
    report.companiesCreated = companies.created;
    if (report.dryRun) throw new DryRunRollback(report);
  });
  try {
    run();
  } catch (error) {
    if (error instanceof DryRunRollback) return error.report;
    throw error;
  }
  return report;
}

/**
 * Imports contacts from CSV text. In `upsert` mode (default) a row whose email already exists
 * fills in that contact's non-empty values; in `create` mode it's skipped. Bad rows are
 * reported and skipped without stopping the import. `dryRun` reports without saving anything.
 */
export function importContacts(ctx: Ctx, csv: string, options: ImportOptions = {}): ImportReport {
  return runImport(ctx, csv, options, 'contacts');
}

/**
 * Imports companies the same way. A row matches an existing company by website, then by name;
 * `upsert` fills it in and `create` skips it, so re-importing never makes duplicates.
 */
export function importCompanies(ctx: Ctx, csv: string, options: ImportOptions = {}): ImportReport {
  return runImport(ctx, csv, options, 'companies');
}

/**
 * Imports deals the same way. Each row is a new deal; its pipeline, stage, contact (by email)
 * and company (by website or name) must already exist, or the row is reported, never guessed.
 * Without a currency column deals use the business's currency.
 */
export function importDeals(ctx: Ctx, csv: string, options: ImportOptions = {}): ImportReport {
  return runImport(ctx, csv, options, 'deals');
}

import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { isErasedAddress } from '../channels/consent.js';
import { parseCsv } from '../util/csv.js';
import { createCompany, findCompanyByDomain } from './companies.js';
import {
  createContact,
  findContactByEmail,
  LIFECYCLE_STAGES,
  updateContact,
  type ContactPatch,
  type LifecycleStage,
} from './contacts.js';
import type { Ctx } from './context.js';
import { listCustomFields, type CustomFieldDef } from './customFields.js';
import { normalizeEmail } from './normalize.js';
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
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
/** Where a CSV column goes: a contact field, `custom.<key>`, or `ignore`. */
export type ImportTarget = ImportField | `custom.${string}` | 'ignore';

const SYNONYMS: Record<ImportField, string[]> = {
  email: ['email', 'emailaddress', 'mail', 'workemail', 'businessemail'],
  firstName: ['firstname', 'givenname', 'first', 'fname', 'forename'],
  lastName: ['lastname', 'surname', 'familyname', 'last', 'lname'],
  fullName: ['name', 'fullname', 'contactname', 'contact'],
  phone: ['phone', 'phonenumber', 'mobile', 'mobilephone', 'cell', 'cellphone', 'tel', 'telephone'],
  company: ['company', 'companyname', 'organization', 'organisation', 'org', 'account', 'business'],
  companyDomain: ['website', 'companywebsite', 'domain', 'companydomain', 'url', 'web'],
  lifecycleStage: ['lifecyclestage', 'lifecycle', 'stage'],
  source: ['source', 'leadsource', 'origin', 'channel'],
};

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Guesses where each column goes from its header. Unknown headers are ignored. */
export function suggestMapping(
  headers: readonly string[],
  customKeys: readonly string[] = [],
): Record<string, ImportTarget> {
  const mapping: Record<string, ImportTarget> = {};
  const used = new Set<ImportTarget>();
  for (const header of headers) {
    const key = squash(header);
    const field = IMPORT_FIELDS.find((f) => SYNONYMS[f].includes(key));
    const custom = customKeys.find((k) => squash(k) === key);
    let target: ImportTarget = 'ignore';
    if (field !== undefined) target = field;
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
  const byName = ctx.db
    .prepare(
      'SELECT id FROM companies WHERE lower(name) = lower(?) AND archived_at IS NULL ORDER BY id',
    )
    .get(name) as { id: string } | undefined;
  if (byName !== undefined) return byName.id;
  counter.created++;
  return createCompany(ctx, { name }).id;
}

function validateMapping(
  mapping: Record<string, string>,
  headers: readonly string[],
  customDefs: Map<string, CustomFieldDef>,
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
    const isField = (IMPORT_FIELDS as readonly string[]).includes(target);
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
  const targets = new Set(Object.values(out));
  if (
    !['email', 'phone', 'firstName', 'lastName', 'fullName'].some((t) =>
      targets.has(t as ImportTarget),
    )
  ) {
    throw new SamError(
      'VALIDATION',
      'Map at least one of: email, phone, first name, last name or full name',
    );
  }
  return out;
}

/**
 * Imports contacts from CSV text. In `upsert` mode (default) a row whose email already exists
 * fills in that contact's non-empty values; in `create` mode it's skipped. Bad rows are
 * reported and skipped without stopping the import. `dryRun` reports without saving anything.
 */
export function importContacts(ctx: Ctx, csv: string, options: ImportOptions = {}): ImportReport {
  const opts = parseInput(optionsSchema, options, 'import options');
  const [headerRow, ...dataRows] = parseCsv(csv);
  const headers = (headerRow ?? []).map((h) => h.trim());
  const customDefs = new Map(listCustomFields(ctx, 'contact').map((d) => [d.key, d]));
  const mapping = validateMapping(
    opts.mapping ?? suggestMapping(headers, [...customDefs.keys()]),
    headers,
    customDefs,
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

  const importRow = (cells: string[]): 'created' | 'updated' | 'skipped' => {
    const values: Partial<Record<ImportField, string>> = {};
    const custom: Record<string, unknown> = {};
    headers.forEach((header, col) => {
      const target = mapping[header] ?? 'ignore';
      const value = (cells[col] ?? '').trim();
      if (target === 'ignore' || value === '') return;
      if (target.startsWith('custom.')) {
        const def = customDefs.get(target.slice(7));
        if (def !== undefined) custom[def.key] = coerceCustom(def, value);
      } else {
        values[target as ImportField] = value;
      }
    });
    const patch: ContactPatch = {};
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
      updateContact(ctx, existing.id, patch);
      return 'updated';
    }
    createContact(ctx, { source: opts.source ?? 'csv import', ...patch });
    return 'created';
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

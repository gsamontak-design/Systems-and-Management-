import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Company } from './companies.js';
import type { Contact } from './contacts.js';
import { hot, type Ctx } from './context.js';
import { listCustomFields, type CustomValues } from './customFields.js';
import { parseInput } from './validation.js';

/**
 * Details that must be filled in before a contact is saved with a given status (lifecycle
 * stage), and before a company is saved at all. Checked by createContact/updateContact and
 * createCompany/updateCompany, so every way in (screens, API, assistant, automations,
 * imports) follows them. Deals have the same thing per pipeline stage: see stageRules.ts.
 */
const CONTACT_LABELS = {
  email: 'email',
  firstName: 'first name',
  lastName: 'last name',
  phone: 'phone',
  companyId: 'company',
  source: 'source',
  ownerId: 'owner',
  country: 'country',
  region: 'region',
  postcode: 'postcode',
} as const;
const COMPANY_LABELS = {
  domain: 'website',
  industry: 'industry',
  ownerId: 'owner',
  country: 'country',
  region: 'region',
  postcode: 'postcode',
  employees: 'number of people',
} as const;
export const CONTACT_ENTRY_FIELDS = Object.keys(CONTACT_LABELS) as (keyof typeof CONTACT_LABELS)[];
export const COMPANY_ENTRY_FIELDS = Object.keys(COMPANY_LABELS) as (keyof typeof COMPANY_LABELS)[];

export interface EntryRules {
  /** Fields needed per lifecycle stage. */
  contact: Record<string, string[]>;
  /** Fields every company needs. */
  company: string[];
}

const KEY = 'entry_rules';
const STAGE =
  /^(subscriber|lead|marketing_qualified|sales_qualified|opportunity|customer|evangelist|other)$/;
const custom = z.string().regex(/^custom\.[a-z][a-z0-9_]{0,62}$/);
const rulesSchema = z
  .object({
    contact: z.record(
      z.string().regex(STAGE),
      z.array(z.union([z.enum(CONTACT_ENTRY_FIELDS), custom])).max(30),
    ),
    company: z.array(z.union([z.enum(COMPANY_ENTRY_FIELDS), custom])).max(30),
  })
  .strict();

export function getEntryRules(ctx: Ctx): EntryRules {
  const row = hot(ctx, 'SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? { contact: {}, company: [] } : (JSON.parse(row.value) as EntryRules);
}

export function saveEntryRules(ctx: Ctx, input: unknown): EntryRules {
  const v = parseInput(rulesSchema, input, 'entry rules');
  const checked = (type: 'contact' | 'company', fields: string[]) => {
    const keys = new Set(listCustomFields(ctx, type).map((f) => `custom.${f.key}`));
    const unknown = fields.find((f) => f.startsWith('custom.') && !keys.has(f));
    if (unknown !== undefined) {
      throw new SamError('VALIDATION', `There is no ${type} field called ${unknown.slice(7)}`);
    }
    return [...new Set(fields)];
  };
  const rules: EntryRules = { contact: {}, company: checked('company', v.company) };
  for (const [stage, fields] of Object.entries(v.contact)) {
    if (fields.length > 0) rules.contact[stage] = checked('contact', fields);
  }
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(rules));
  return rules;
}

interface Target {
  contact: Contact;
  company: Company;
}

/** The needed fields that are empty, by their plain names. */
function missingFields<T extends keyof Target>(ctx: Ctx, type: T, needs: string[], r: Target[T]) {
  const labels: Record<string, string> = type === 'contact' ? CONTACT_LABELS : COMPANY_LABELS;
  const values = r as unknown as Record<string, unknown> & { custom: CustomValues };
  const empty = needs.filter((f) => {
    const value = f.startsWith('custom.') ? values.custom[f.slice(7)] : values[f];
    return value === undefined || value === null || value === '';
  });
  if (empty.length === 0) return [];
  const customs = new Map(listCustomFields(ctx, type).map((f) => [`custom.${f.key}`, f.label]));
  // A custom field deleted since the rule was made can't be filled in, so it isn't asked for.
  return empty.flatMap((f) => labels[f] ?? customs.get(f) ?? []);
}

function needsOf<T extends keyof Target>(ctx: Ctx, type: T, r: Target[T]): string[] {
  const rules = getEntryRules(ctx);
  return type === 'contact' ? (rules.contact[(r as Contact).lifecycleStage] ?? []) : rules.company;
}

function refuse<T extends keyof Target>(type: T, r: Target[T], missing: string[]): void {
  if (missing.length === 0) return;
  const what =
    type === 'contact'
      ? `a contact is saved as "${(r as Contact).lifecycleStage.replaceAll('_', ' ')}"`
      : 'a company is saved';
  throw new SamError('VALIDATION', `Before ${what}, fill in: ${missing.join(', ')}`);
}

/** Stops a new contact or company being saved while something it needs is empty. */
export function checkEntryRules<T extends keyof Target>(ctx: Ctx, type: T, r: Target[T]): void {
  refuse(type, r, missingFields(ctx, type, needsOf(ctx, type, r), r));
}

/** What the rules need for a contact that is already saved and still empty, by plain names. */
export function missingEntryDetails(ctx: Ctx, contact: Contact): string[] {
  return missingFields(ctx, 'contact', needsOf(ctx, 'contact', contact), contact);
}

/**
 * The same for a change. A record made before the rule can still be edited; it is refused only
 * when it moves to a status with needs, or when the change empties something needed.
 */
export function checkEntryRulesOnUpdate<T extends keyof Target>(
  ctx: Ctx,
  type: T,
  before: Target[T],
  after: Target[T],
): void {
  const needs = needsOf(ctx, type, after);
  if (needs.length === 0) return;
  const missing = missingFields(ctx, type, needs, after);
  const moved =
    type === 'contact' && (before as Contact).lifecycleStage !== (after as Contact).lifecycleStage;
  const already = new Set(moved ? [] : missingFields(ctx, type, needs, before));
  refuse(
    type,
    after,
    missing.filter((f) => !already.has(f)),
  );
}

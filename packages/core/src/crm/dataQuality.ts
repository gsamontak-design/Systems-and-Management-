import { z } from 'zod';
import { suggestDomain } from '../util/suggestDomain.js';
import { changeEach, type BulkResult } from './bulk.js';
import { updateCompany } from './companies.js';
import { updateContact } from './contacts.js';
import type { Ctx } from './context.js';
import { updateDeal } from './deals.js';
import { HISTORY_RECORDS, type HistoryRecord } from './history.js';
import { checkOwner } from './owners.js';
import { parseInput } from './validation.js';
import { wrongName } from './wrongName.js';
import { wrongPhone } from './wrongPhone.js';

/**
 * How complete and fresh the records are, and which ones to look at: details that are
 * missing, records nobody touched for a while, and details that look wrong.
 */
const DAY_MS = 86_400_000;

/** The details a record should have, as [field, plain name]. */
const WANTED: Record<HistoryRecord, [field: string, label: string][]> = {
  contact: [
    ['email', 'email'],
    ['phone', 'phone'],
    ['ownerId', 'owner'],
    ['companyId', 'company'],
  ],
  company: [
    ['domain', 'website'],
    ['industry', 'industry'],
    ['ownerId', 'owner'],
  ],
  deal: [
    ['amountCents', 'amount'],
    ['closeDate', 'close date'],
    ['ownerId', 'owner'],
    ['contactId', 'contact'],
  ],
};

interface Row extends Record<string, string | number | null> {
  id: string;
  name: string | null;
  updated_at: string;
  touched: string;
  ownerName: string | null;
}

/** The records that count: not archived, and for deals only the ones still open. */
const ROWS: Record<HistoryRecord, string> = {
  contact: `SELECT r.id, trim(coalesce(r.first_name, '') || ' ' || coalesce(r.last_name, '')) AS name,
      r.email, r.phone, r.owner_id AS ownerId, r.company_id AS companyId, r.first_name AS firstName,
      r.last_name AS lastName, r.updated_at, u.name AS ownerName,
      max(r.updated_at, coalesce((SELECT max(e.occurred_at) FROM events e WHERE e.contact_id = r.id), '')) AS touched
    FROM contacts r LEFT JOIN users u ON u.id = r.owner_id WHERE r.archived_at IS NULL ORDER BY r.id`,
  company: `SELECT r.id, r.name, r.domain, r.industry, r.owner_id AS ownerId, r.updated_at, u.name AS ownerName,
      max(r.updated_at, coalesce((SELECT max(e.occurred_at) FROM events e WHERE e.company_id = r.id), '')) AS touched
    FROM companies r LEFT JOIN users u ON u.id = r.owner_id WHERE r.archived_at IS NULL ORDER BY r.id`,
  deal: `SELECT r.id, r.name, r.amount_cents AS amountCents, r.close_date AS closeDate, r.owner_id AS ownerId,
      r.contact_id AS contactId, r.updated_at, u.name AS ownerName,
      max(r.updated_at, coalesce((SELECT max(e.occurred_at) FROM events e WHERE e.deal_id = r.id), '')) AS touched
    FROM deals r JOIN pipeline_stages s ON s.id = r.stage_id LEFT JOIN users u ON u.id = r.owner_id
    WHERE r.archived_at IS NULL AND s.outcome = 'open' ORDER BY r.id`,
};

const DOMAINS = [
  'gmail.com',
  'hotmail.com',
  'outlook.com',
  'yahoo.com',
  'icloud.com',
  'googlemail.com',
  'live.com',
  'aol.com',
  'hotmail.co.uk',
  'yahoo.co.uk',
  'btinternet.com',
];
/** Real addresses that are one letter away from a bigger name. */
const REAL_DOMAINS = new Set(['mail.com', 'ymail.com', 'email.com', 'yahoo.co', 'gmail.co']);

/** The email with a mistyped ending put right, or null when it looks fine. */
export function correctedEmail(email: string): string | null {
  const at = email.lastIndexOf('@');
  const domain = email.slice(at + 1).toLowerCase();
  if (at < 1 || REAL_DOMAINS.has(domain)) return null;
  const better =
    suggestDomain(domain, DOMAINS) ??
    (/\.(con|cmo|ocm|comm)$/.test(domain) ? domain.replace(/\.\w+$/, '.com') : null);
  return better === null ? null : `${email.slice(0, at)}@${better}`;
}

export interface Wrong {
  /** The field to fix, as the record's own update takes it. */
  field: string;
  reason: string;
  value: string;
  /** What it was probably meant to be. */
  suggestion: string | null;
}

function wrongIn(type: HistoryRecord, r: Row, today: string): Wrong[] {
  const out: Wrong[] = [];
  const check = (field: string, reason: (value: string) => string | null) => {
    const value = r[field];
    if (typeof value !== 'string' || value === '') return;
    const why = reason(value);
    if (why !== null) out.push({ field, reason: why, value, suggestion: null });
  };
  if (type === 'contact') {
    const better = r.email === null ? null : correctedEmail(String(r.email));
    if (better !== null) {
      out.push({
        field: 'email',
        reason: 'The email ending looks mistyped',
        value: String(r.email),
        suggestion: better,
      });
    }
    check('phone', wrongPhone);
    check('firstName', wrongName);
    check('lastName', wrongName);
  }
  if (type === 'deal') {
    check('closeDate', (d) =>
      d < today ? 'The close date has passed and the deal is open' : null,
    );
  }
  if (type === 'company') {
    check('name', (n) =>
      wrongName(n) === 'The name looks like a placeholder' || !/[\p{L}\p{N}]/u.test(n)
        ? 'The name looks like a placeholder'
        : null,
    );
  }
  return out;
}

export interface QualityIssue {
  /** "missing:email", "old" or "wrong". */
  id: string;
  label: string;
  records: number;
}

export interface QualityOverview {
  type: HistoryRecord;
  total: number;
  /** 0 to 100: the average of the two below; null without records. */
  score: number | null;
  /** How many of the wanted details are filled in, out of 100. */
  complete: number | null;
  /** How many records were touched lately, out of 100. */
  fresh: number | null;
  issues: QualityIssue[];
}

const days = z.number().int().min(7).max(3650).default(180);
const overviewSchema = z.object({ days }).strict();

const isEmpty = (v: string | number | null | undefined) =>
  v === null || v === undefined || v === '';

/** The day in UTC, as deals' close dates are compared elsewhere. */
const limits = (ctx: Ctx, olderThan: number) => ({
  today: ctx.now().toISOString().slice(0, 10),
  cutoff: new Date(ctx.now().getTime() - olderThan * DAY_MS).toISOString(),
});

/** The score and the things to look at, for contacts, companies and open deals. */
export function dataQuality(
  ctx: Ctx,
  options: z.input<typeof overviewSchema> = {},
): QualityOverview[] {
  const v = parseInput(overviewSchema, options, 'data quality options');
  const { today, cutoff } = limits(ctx, v.days);
  return HISTORY_RECORDS.map((type) => {
    // shortcut: reads every record; count in SQL if a workspace with 100,000s of records gets slow.
    const rows = ctx.db.prepare(ROWS[type]).all() as Row[];
    const wanted = WANTED[type];
    const missing = wanted.map(([field]) => rows.filter((r) => isEmpty(r[field])).length);
    const old = rows.filter((r) => r.touched < cutoff).length;
    const wrong = rows.filter((r) => wrongIn(type, r, today).length > 0).length;
    const of100 = (part: number, whole: number) =>
      whole === 0 ? null : Math.round((part / whole) * 100);
    const cells = rows.length * wanted.length;
    const complete = of100(cells - missing.reduce((a, b) => a + b, 0), cells);
    const fresh = of100(rows.length - old, rows.length);
    return {
      type,
      total: rows.length,
      score: complete === null || fresh === null ? null : Math.round((complete + fresh) / 2),
      complete,
      fresh,
      issues: [
        ...wanted.map(([field, label], i) => ({
          id: `missing:${field}`,
          label: `No ${label}`,
          records: missing[i] ?? 0,
        })),
        { id: 'old', label: 'Not touched for a while', records: old },
        { id: 'wrong', label: 'Looks wrong', records: wrong },
      ],
    };
  });
}

export interface QualityRecord {
  id: string;
  name: string;
  ownerName: string | null;
  touchedAt: string;
  wrong: Wrong[];
}

const recordsSchema = z
  .object({
    type: z.enum(HISTORY_RECORDS),
    issue: z.string().min(1).max(40),
    days,
    limit: z.number().int().min(1).max(1000).default(100),
  })
  .strict();

/** The records with one problem: the ones left alone longest first when they are old. */
export function dataQualityRecords(
  ctx: Ctx,
  options: z.input<typeof recordsSchema>,
): { items: QualityRecord[]; total: number } {
  const v = parseInput(recordsSchema, options, 'data quality list');
  const { today, cutoff } = limits(ctx, v.days);
  const field = WANTED[v.type].find(([f]) => `missing:${f}` === v.issue)?.[0];
  const matches = (ctx.db.prepare(ROWS[v.type]).all() as Row[])
    .map((r) => ({ r, wrong: v.issue === 'wrong' ? wrongIn(v.type, r, today) : [] }))
    .filter(({ r, wrong }) =>
      field !== undefined
        ? isEmpty(r[field])
        : v.issue === 'old'
          ? r.touched < cutoff
          : wrong.length > 0,
    );
  if (v.issue === 'old') matches.sort((a, b) => a.r.touched.localeCompare(b.r.touched));
  return {
    total: matches.length,
    items: matches.slice(0, v.limit).map(({ r, wrong }) => ({
      id: r.id,
      name: String([r.name, r.email, r.phone].find((x) => !isEmpty(x)) ?? 'No name'),
      ownerName: r.ownerName,
      touchedAt: r.touched,
      wrong,
    })),
  };
}

const ownerSchema = z
  .object({
    type: z.enum(HISTORY_RECORDS),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    ownerId: z.string().min(1).nullable(),
  })
  .strict();

/** Gives many contacts, companies or deals to one person. */
export function assignOwner(ctx: Ctx, input: z.input<typeof ownerSchema>): BulkResult {
  const { type, ids, ownerId } = parseInput(ownerSchema, input, 'owner for many records');
  checkOwner(ctx, ownerId);
  const update = { contact: updateContact, company: updateCompany, deal: updateDeal }[type];
  return changeEach(ctx, ids, (id) => {
    update(ctx, id, { ownerId });
  });
}

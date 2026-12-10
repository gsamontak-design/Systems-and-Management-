import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from './context.js';
import { recordEvent } from '../events/events.js';
import { logChanges } from './history.js';
import { applyCustomValues, type CustomValues } from './customFields.js';
import { normalizeDomain } from './normalize.js';
import { DEFAULT_PAGE_SIZE, pageInput, toPage, type Page } from './pagination.js';
import { checkOwner } from './owners.js';
import { likePattern, notFound, parseInput } from './validation.js';

export interface Company {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  /** The team member who looks after this company, or null. */
  ownerId: string | null;
  /** The company this one belongs to (a group, head office), or null. */
  parentId: string | null;
  custom: CustomValues;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

interface CompanyRow {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  owner_id: string | null;
  parent_id: string | null;
  custom: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

const text = (max: number) => z.string().trim().min(1).max(max);

const createSchema = z
  .object({
    name: text(200),
    domain: z.string().nullish(),
    industry: text(100).nullish(),
    ownerId: z.string().min(1).nullish(),
    parentId: z.string().min(1).nullish(),
    custom: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateSchema = createSchema.partial().strict();

export type CompanyInput = z.input<typeof createSchema>;
export type CompanyPatch = z.input<typeof updateSchema>;

function fromRow(r: CompanyRow): Company {
  return {
    id: r.id,
    name: r.name,
    domain: r.domain,
    industry: r.industry,
    ownerId: r.owner_id,
    parentId: r.parent_id,
    custom: JSON.parse(r.custom) as CustomValues,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  };
}

function domainOrThrow(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null;
  const domain = normalizeDomain(raw);
  if (domain === null) {
    throw new SamError('VALIDATION', `Invalid domain: ${raw}`, {
      details: { issues: [{ path: 'domain', message: 'not a valid domain' }] },
    });
  }
  return domain;
}

function assertDomainFree(ctx: Ctx, domain: string | null, selfId?: string): void {
  if (domain === null) return;
  const existing = ctx.db.prepare('SELECT id FROM companies WHERE domain = ?').get(domain) as
    { id: string } | undefined;
  if (existing !== undefined && existing.id !== selfId) {
    throw new SamError('CONFLICT', `A company with domain ${domain} already exists`, {
      details: { existingId: existing.id, field: 'domain' },
    });
  }
}

/** True when `id` is `ofId` itself or one of its branches (at any depth). */
export function isBranchOf(ctx: Ctx, id: string, ofId: string): boolean {
  for (let at: string | null = id, i = 0; at !== null && i < 100; i++) {
    if (at === ofId) return true;
    const row = ctx.db.prepare('SELECT parent_id FROM companies WHERE id = ?').get(at) as
      { parent_id: string | null } | undefined;
    at = row?.parent_id ?? null;
  }
  return false;
}

/** The parent must exist and must not be the company itself or one of its own branches. */
function checkParent(ctx: Ctx, parentId: string | null | undefined, selfId?: string): void {
  if (parentId === undefined || parentId === null) return;
  getCompany(ctx, parentId);
  if (selfId !== undefined && isBranchOf(ctx, parentId, selfId)) {
    throw new SamError('VALIDATION', 'A company cannot belong to itself or one of its branches');
  }
}

/** The companies that belong to this one. */
export function companyBranches(ctx: Ctx, id: string): Company[] {
  return (
    ctx.db
      .prepare('SELECT * FROM companies WHERE parent_id = ? AND archived_at IS NULL ORDER BY name')
      .all(id) as CompanyRow[]
  ).map(fromRow);
}

export function getCompany(ctx: Ctx, id: string): Company {
  const row = ctx.db.prepare('SELECT * FROM companies WHERE id = ?').get(id) as
    CompanyRow | undefined;
  if (row === undefined) throw notFound('Company', id);
  return fromRow(row);
}

export function findCompanyByDomain(ctx: Ctx, rawDomain: string): Company | null {
  const domain = normalizeDomain(rawDomain);
  if (domain === null) return null;
  const row = ctx.db.prepare('SELECT * FROM companies WHERE domain = ?').get(domain) as
    CompanyRow | undefined;
  return row === undefined ? null : fromRow(row);
}

export function createCompany(ctx: Ctx, input: CompanyInput): Company {
  const v = parseInput(createSchema, input, 'company');
  checkOwner(ctx, v.ownerId);
  checkParent(ctx, v.parentId);
  const domain = domainOrThrow(v.domain);
  assertDomainFree(ctx, domain);
  const custom = applyCustomValues(ctx, 'company', {}, v.custom);
  const at = timestamp(ctx);
  const row: CompanyRow = {
    id: ctx.newId(),
    name: v.name,
    domain,
    industry: v.industry ?? null,
    owner_id: v.ownerId ?? null,
    parent_id: v.parentId ?? null,
    custom: JSON.stringify(custom),
    created_at: at,
    updated_at: at,
    archived_at: null,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO companies (id, name, domain, industry, owner_id, parent_id, custom, created_at,
           updated_at, archived_at)
         VALUES (@id, @name, @domain, @industry, @owner_id, @parent_id, @custom, @created_at,
           @updated_at, @archived_at)`,
      )
      .run(row);
    recordEvent(ctx, {
      type: 'company.created',
      companyId: row.id,
      source: 'system',
      properties: { name: row.name, domain: row.domain },
    });
  })();
  return fromRow(row);
}

export function updateCompany(ctx: Ctx, id: string, patch: CompanyPatch): Company {
  const v = parseInput(updateSchema, patch, 'company update');
  const current = getCompany(ctx, id);
  if (v.ownerId !== current.ownerId) checkOwner(ctx, v.ownerId);
  if (v.parentId !== undefined && v.parentId !== current.parentId) checkParent(ctx, v.parentId, id);
  const domain = v.domain === undefined ? current.domain : domainOrThrow(v.domain);
  assertDomainFree(ctx, domain, id);
  const next = {
    id,
    name: v.name ?? current.name,
    domain,
    industry: v.industry === undefined ? current.industry : v.industry,
    owner_id: v.ownerId === undefined ? current.ownerId : v.ownerId,
    parent_id: v.parentId === undefined ? current.parentId : v.parentId,
    custom: JSON.stringify(applyCustomValues(ctx, 'company', current.custom, v.custom)),
    updated_at: timestamp(ctx),
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE companies SET name = @name, domain = @domain, industry = @industry,
       owner_id = @owner_id, parent_id = @parent_id, custom = @custom, updated_at = @updated_at
       WHERE id = @id`,
      )
      .run(next);
    logCompanyChanges(ctx, current);
  })();
  return getCompany(ctx, id);
}

export const COMPANY_HISTORY_FIELDS = [
  'name',
  'domain',
  'industry',
  'ownerId',
  'parentId',
  'archivedAt',
] as const;

/** Writes what changed since `before` to the company's field history. */
export function logCompanyChanges(ctx: Ctx, before: Company): void {
  logChanges(ctx, 'company', before, getCompany(ctx, before.id), COMPANY_HISTORY_FIELDS);
}

export function setCompanyArchived(ctx: Ctx, id: string, archived: boolean): Company {
  const current = getCompany(ctx, id);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE companies SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archived ? at : null, at, id);
    if ((current.archivedAt !== null) !== archived) logCompanyChanges(ctx, current);
  })();
  return getCompany(ctx, id);
}

const listSchema = z.object({ ...pageInput, search: z.string().trim().min(1).optional() }).strict();
export type CompanyListOptions = z.input<typeof listSchema>;

export function listCompanies(ctx: Ctx, options: CompanyListOptions = {}): Page<Company> {
  const v = parseInput(listSchema, options, 'company list options');
  const limit = v.limit ?? DEFAULT_PAGE_SIZE;
  const where: string[] = [];
  const params: unknown[] = [];
  if (v.includeArchived !== true) where.push('archived_at IS NULL');
  if (v.after !== undefined) {
    where.push('id > ?');
    params.push(v.after);
  }
  if (v.search !== undefined) {
    where.push("(name LIKE ? ESCAPE '\\' OR domain LIKE ? ESCAPE '\\')");
    const p = likePattern(v.search);
    params.push(p, p);
  }
  const sql = `SELECT * FROM companies ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id LIMIT ?`;
  const rows = ctx.db.prepare(sql).all(...params, limit + 1) as CompanyRow[];
  return toPage(rows, limit, fromRow);
}

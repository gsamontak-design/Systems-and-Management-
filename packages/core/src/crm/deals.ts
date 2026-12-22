import { defaultCurrency } from '../revenue/money.js';
import { DEAL_DAY, convertedSql } from '../revenue/currency.js';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { recordEvent } from '../events/events.js';
import { businessToday } from '../revenue/documents.js';
import { DATE_RANGES, dateRange } from '../util/dateRange.js';
import { logChanges, madeByAi } from './history.js';
import { hasLabelSql } from './labels.js';
import { applyCustomValues, type CustomValues } from './customFields.js';
import { DEFAULT_PAGE_SIZE, pageInput, toPage, type Page } from './pagination.js';
import {
  ensureDefaultPipeline,
  getPipeline,
  getStage,
  STAGE_OUTCOMES,
  type PipelineStage,
  type StageOutcome,
} from './pipelines.js';
import { checkOwner } from './owners.js';
import { checkStageRules } from './stageRules.js';
import { notFound, parseInput } from './validation.js';

export interface Deal {
  id: string;
  name: string;
  pipelineId: string;
  stageId: string;
  amountCents: number | null;
  currency: string;
  contactId: string | null;
  companyId: string | null;
  closeDate: string | null;
  /** The team member who looks after this deal, or null. */
  ownerId: string | null;
  /** Who else the customer is looking at, or who the deal was lost to. */
  competitor: string | null;
  custom: CustomValues;
  labels: string[];
  /** Which AI made it (and who approved that), or null when people did. */
  madeByAi: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  archivedAt: string | null;
  /** Why it was won or lost; null while the deal is open. */
  reason: string | null;
}

interface DealRow {
  id: string;
  name: string;
  pipeline_id: string;
  stage_id: string;
  amount_cents: number | null;
  currency: string;
  contact_id: string | null;
  company_id: string | null;
  close_date: string | null;
  owner_id: string | null;
  competitor: string | null;
  custom: string;
  labels: string;
  made_by_ai: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  archived_at: string | null;
  reason: string | null;
}

export interface StageChange {
  id: string;
  dealId: string;
  fromStageId: string | null;
  toStageId: string;
  changedAt: string;
}

/** Money in major units (e.g. 1250.5 dollars), at most 2 decimal places. */
const amount = z
  .number()
  .nonnegative()
  .max(1e13)
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'at most 2 decimal places');

const isoDate = z.iso.date();

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    pipelineId: z.string().min(1).optional(),
    stageId: z.string().min(1).optional(),
    amount: amount.nullish(),
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/, 'must be a 3-letter currency code')
      .optional(),
    contactId: z.string().min(1).nullish(),
    companyId: z.string().min(1).nullish(),
    closeDate: isoDate.nullish(),
    ownerId: z.string().min(1).nullish(),
    competitor: z.string().trim().max(100).nullish(),
    custom: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const updateSchema = createSchema.omit({ pipelineId: true, stageId: true }).partial().strict();

export type DealInput = z.input<typeof createSchema>;
export type DealPatch = z.input<typeof updateSchema>;

function fromRow(r: DealRow): Deal {
  return {
    id: r.id,
    name: r.name,
    pipelineId: r.pipeline_id,
    stageId: r.stage_id,
    amountCents: r.amount_cents,
    currency: r.currency,
    contactId: r.contact_id,
    companyId: r.company_id,
    closeDate: r.close_date,
    ownerId: r.owner_id,
    competitor: r.competitor,
    custom: JSON.parse(r.custom) as CustomValues,
    labels: JSON.parse(r.labels) as string[],
    madeByAi: r.made_by_ai,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
    archivedAt: r.archived_at,
    reason: r.reason,
  };
}

const toCents = (n: number | null | undefined): number | null =>
  n === undefined || n === null ? null : Math.round(n * 100);

/** A cleared box is nobody. */
const named = (s: string | null | undefined) => (s === undefined || s === '' ? null : s);

/** What a lost deal says when nobody gave a reason (automations and older callers). */
export const NO_REASON = 'No reason given';

function closedAtFor(stage: PipelineStage, at: string): string | null {
  return stage.outcome === 'open' ? null : at;
}

function recordStage(ctx: Ctx, dealId: string, from: string | null, to: string, at: string): void {
  ctx.db
    .prepare(
      `INSERT INTO deal_stage_history (id, deal_id, from_stage_id, to_stage_id, changed_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(ctx.newId(), dealId, from, to, at);
}

export function getDeal(ctx: Ctx, id: string): Deal {
  const row = ctx.db.prepare('SELECT * FROM deals WHERE id = ?').get(id) as DealRow | undefined;
  if (row === undefined) throw notFound('Deal', id);
  return fromRow(row);
}

function resolveStage(ctx: Ctx, pipelineId?: string, stageId?: string): PipelineStage {
  if (stageId !== undefined) {
    const stage = getStage(ctx, stageId);
    if (pipelineId !== undefined && stage.pipelineId !== pipelineId) {
      throw new SamError('VALIDATION', 'That stage is not in that pipeline', {
        details: { issues: [{ path: 'stageId', message: 'not in the given pipeline' }] },
      });
    }
    return stage;
  }
  const pipeline =
    pipelineId === undefined ? ensureDefaultPipeline(ctx) : getPipeline(ctx, pipelineId);
  const first = pipeline.stages.find((s) => s.outcome === 'open');
  /* v8 ignore next 3 -- pipelines are validated to always have an open stage */
  if (first === undefined) {
    throw new SamError('VALIDATION', `Pipeline ${pipeline.id} has no open stage`);
  }
  return first;
}

export function createDeal(ctx: Ctx, input: DealInput): Deal {
  const v = parseInput(createSchema, input, 'deal');
  const stage = resolveStage(ctx, v.pipelineId, v.stageId);
  if (v.contactId !== undefined && v.contactId !== null) getContact(ctx, v.contactId);
  if (v.companyId !== undefined && v.companyId !== null) getCompany(ctx, v.companyId);
  checkOwner(ctx, v.ownerId);
  const at = timestamp(ctx);
  const row: DealRow = {
    id: ctx.newId(),
    name: v.name,
    pipeline_id: stage.pipelineId,
    stage_id: stage.id,
    amount_cents: toCents(v.amount),
    currency: (v.currency ?? defaultCurrency(ctx)).toUpperCase(),
    contact_id: v.contactId ?? null,
    company_id: v.companyId ?? null,
    close_date: v.closeDate ?? null,
    owner_id: v.ownerId ?? null,
    competitor: named(v.competitor),
    custom: JSON.stringify(applyCustomValues(ctx, 'deal', {}, v.custom, toCents(v.amount))),
    labels: '[]',
    made_by_ai: madeByAi(ctx),
    created_at: at,
    updated_at: at,
    closed_at: closedAtFor(stage, at),
    archived_at: null,
    reason: stage.outcome === 'lost' ? NO_REASON : null,
  };
  checkStageRules(ctx, fromRow(row), stage.id);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO deals (id, name, pipeline_id, stage_id, amount_cents, currency, contact_id,
           company_id, close_date, owner_id, custom, created_at, updated_at, closed_at, archived_at,
           reason, made_by_ai, competitor)
         VALUES (@id, @name, @pipeline_id, @stage_id, @amount_cents, @currency, @contact_id,
           @company_id, @close_date, @owner_id, @custom, @created_at, @updated_at, @closed_at,
           @archived_at, @reason, @made_by_ai, @competitor)`,
      )
      .run(row);
    recordStage(ctx, row.id, null, stage.id, at);
    recordEvent(ctx, {
      type: 'deal.created',
      dealId: row.id,
      ...(row.contact_id === null ? {} : { contactId: row.contact_id }),
      ...(row.company_id === null ? {} : { companyId: row.company_id }),
      source: 'system',
      properties: {
        name: row.name,
        amountCents: row.amount_cents,
        currency: row.currency,
        stageId: stage.id,
        outcome: stage.outcome,
      },
    });
  })();
  return fromRow(row);
}

export function updateDeal(ctx: Ctx, id: string, patch: DealPatch): Deal {
  const v = parseInput(updateSchema, patch, 'deal update');
  const d = getDeal(ctx, id);
  if (v.contactId !== undefined && v.contactId !== null) getContact(ctx, v.contactId);
  if (v.companyId !== undefined && v.companyId !== null) getCompany(ctx, v.companyId);
  if (v.ownerId !== d.ownerId) checkOwner(ctx, v.ownerId);
  const save = ctx.db.prepare(
    `UPDATE deals SET name = @name, amount_cents = @amount_cents, currency = @currency,
         contact_id = @contact_id, company_id = @company_id, close_date = @close_date,
         owner_id = @owner_id, competitor = @competitor, custom = @custom, updated_at = @updated_at
       WHERE id = @id`,
  );
  const amountCents = v.amount === undefined ? d.amountCents : toCents(v.amount);
  ctx.db.transaction(() => {
    save.run({
      id,
      name: v.name ?? d.name,
      amount_cents: amountCents,
      currency: v.currency === undefined ? d.currency : v.currency.toUpperCase(),
      contact_id: v.contactId === undefined ? d.contactId : v.contactId,
      company_id: v.companyId === undefined ? d.companyId : v.companyId,
      close_date: v.closeDate === undefined ? d.closeDate : v.closeDate,
      owner_id: v.ownerId === undefined ? d.ownerId : v.ownerId,
      competitor: v.competitor === undefined ? d.competitor : named(v.competitor),
      custom: JSON.stringify(applyCustomValues(ctx, 'deal', d.custom, v.custom, amountCents)),
      updated_at: timestamp(ctx),
    });
    logDealChanges(ctx, d);
  })();
  return getDeal(ctx, id);
}

const HISTORY_FIELDS = [
  'name',
  'amountCents',
  'currency',
  'contactId',
  'companyId',
  'closeDate',
  'ownerId',
  'competitor',
  'pipelineId',
  'stageId',
  'reason',
  'archivedAt',
] as const;

/** Writes what changed since `before` to the deal's field history. */
function logDealChanges(ctx: Ctx, before: Deal): void {
  logChanges(ctx, 'deal', before, getDeal(ctx, before.id), HISTORY_FIELDS);
}

const reasonSchema = z.string().trim().min(1).max(200).optional();

/**
 * Moves a deal to a stage (which may be in another pipeline). Moving into a won or lost
 * stage closes it; moving back to an open stage reopens it. Every move is recorded.
 * `reason` says why it was won or lost; a lost deal without one gets "No reason given".
 */
export function moveDeal(ctx: Ctx, id: string, stageId: string, reason?: string): Deal {
  const why = parseInput(reasonSchema, reason, 'reason');
  const d = getDeal(ctx, id);
  const stage = getStage(ctx, stageId);
  if (stage.id === d.stageId) return d;
  checkStageRules(ctx, d, stage.id);
  const at = timestamp(ctx);
  const kept =
    stage.outcome === 'open' ? null : (why ?? (stage.outcome === 'lost' ? NO_REASON : null));
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE deals SET pipeline_id = ?, stage_id = ?, closed_at = ?, reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(stage.pipelineId, stage.id, closedAtFor(stage, at), kept, at, id);
    recordStage(ctx, id, d.stageId, stage.id, at);
    logDealChanges(ctx, d);
    const base = {
      dealId: id,
      ...(d.contactId === null ? {} : { contactId: d.contactId }),
      ...(d.companyId === null ? {} : { companyId: d.companyId }),
      source: 'system' as const,
    };
    recordEvent(ctx, {
      ...base,
      type: 'deal.stage_changed',
      properties: { fromStageId: d.stageId, toStageId: stage.id, outcome: stage.outcome },
    });
    if (stage.outcome !== 'open') {
      recordEvent(ctx, {
        ...base,
        type: stage.outcome === 'won' ? 'deal.won' : 'deal.lost',
        properties: {
          amountCents: d.amountCents,
          currency: d.currency,
          ...(kept === null ? {} : { reason: kept }),
        },
      });
    }
  })();
  return getDeal(ctx, id);
}

export function setDealArchived(ctx: Ctx, id: string, archived: boolean): Deal {
  const d = getDeal(ctx, id);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE deals SET archived_at = ?, updated_at = ? WHERE id = ?')
      .run(archived ? at : null, at, id);
    if ((d.archivedAt !== null) !== archived) logDealChanges(ctx, d);
  })();
  return getDeal(ctx, id);
}

export function dealStageHistory(ctx: Ctx, id: string): StageChange[] {
  getDeal(ctx, id);
  const rows = ctx.db
    .prepare('SELECT * FROM deal_stage_history WHERE deal_id = ? ORDER BY id')
    .all(id) as {
    id: string;
    deal_id: string;
    from_stage_id: string | null;
    to_stage_id: string;
    changed_at: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    dealId: r.deal_id,
    fromStageId: r.from_stage_id,
    toStageId: r.to_stage_id,
    changedAt: r.changed_at,
  }));
}

export const DEAL_SORTS = ['amount', 'close_date'] as const;

const homeAmount = z.number().nonnegative().max(1e13);

/** Ways to narrow down deals, shared by the list, the board's totals and saved views. */
export const dealFilterFields = {
  /** A team member's id, or "none" for deals nobody looks after. */
  ownerId: z.string().min(1).optional(),
  /** Amounts in the home currency, both ends included. */
  amountMin: homeAmount.optional(),
  amountMax: homeAmount.optional(),
  /** Close dates, both ends included. */
  closeFrom: isoDate.optional(),
  closeTo: isoDate.optional(),
  /** This month, next quarter and so on, counted from the day the list is opened. */
  closing: z.enum(DATE_RANGES).optional(),
  label: z.string().min(1).optional(),
};
const filterSchema = z.object(dealFilterFields).strict();
export type DealFilters = z.input<typeof filterSchema>;

/** SQL conditions (on `deals d`) for deal filters, and their values. */
function filterSql(ctx: Ctx, v: z.output<typeof filterSchema>): [string, unknown][] {
  const home = convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'));
  const closing = v.closing && dateRange(v.closing, businessToday(ctx));
  const conditions: [string, unknown][] = [
    ['round(' + home + ') >= ?', v.amountMin === undefined ? undefined : toCents(v.amountMin)],
    ['round(' + home + ') <= ?', v.amountMax === undefined ? undefined : toCents(v.amountMax)],
    ['d.close_date >= ?', v.closeFrom],
    ['d.close_date <= ?', v.closeTo],
    [hasLabelSql('d.labels'), v.label],
    ['d.close_date >= ?', closing?.from],
    ['d.close_date <= ?', closing?.to],
    v.ownerId === 'none'
      ? ["(d.owner_id IS NULL AND ? = 'none')", v.ownerId]
      : ['d.owner_id = ?', v.ownerId],
  ];
  return conditions.filter(([, value]) => value !== undefined);
}

const listSchema = z
  .object({
    ...pageInput,
    ...dealFilterFields,
    pipelineId: z.string().min(1).optional(),
    stageId: z.string().min(1).optional(),
    contactId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    outcome: z.enum(STAGE_OUTCOMES).optional(),
    /** Biggest first or closing soonest first (one page only); left out, oldest first. */
    sort: z.enum(DEAL_SORTS).optional(),
  })
  .strict()
  .refine((v) => v.sort === undefined || v.after === undefined, {
    error: 'a sorted list has no next page',
    path: ['sort'],
  });
export type DealListOptions = z.input<typeof listSchema>;

export function listDeals(ctx: Ctx, options: DealListOptions = {}): Page<Deal> {
  const v = parseInput(listSchema, options, 'deal list options');
  const limit = v.limit ?? DEFAULT_PAGE_SIZE;
  const where: string[] = [];
  const params: unknown[] = [];
  if (v.includeArchived !== true) where.push('d.archived_at IS NULL');
  const eq: [string, string | undefined][] = [
    ['d.pipeline_id', v.pipelineId],
    ['d.stage_id', v.stageId],
    ['d.contact_id', v.contactId],
    ['d.company_id', v.companyId],
    ['s.outcome', v.outcome],
  ];
  for (const [column, value] of eq) {
    if (value !== undefined) {
      where.push(`${column} = ?`);
      params.push(value);
    }
  }
  for (const [condition, value] of filterSql(ctx, v)) {
    where.push(condition);
    params.push(value);
  }
  if (v.after !== undefined) {
    where.push('d.id > ?');
    params.push(v.after);
  }
  const order =
    v.sort === 'amount'
      ? `${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'))} DESC NULLS LAST, d.id`
      : v.sort === 'close_date'
        ? 'd.close_date NULLS LAST, d.id'
        : 'd.id';
  const sql = `SELECT d.* FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`;
  const rows = ctx.db.prepare(sql).all(...params, limit + 1) as DealRow[];
  const page = toPage(rows, limit, fromRow);
  return v.sort === undefined ? page : { ...page, nextCursor: null };
}

export interface StageSummary {
  stageId: string;
  name: string;
  outcome: StageOutcome;
  probability: number;
  /** Totals per currency code, in cents. */
  totals: Record<string, { count: number; amountCents: number; weightedCents: number }>;
  /** Everything converted into the home currency; `unconverted` deals have no rate. */
  home: { currency: string; amountCents: number; weightedCents: number; unconverted: number };
}

/** Per-stage deal counts, value and probability-weighted value (a simple forecast). */
export function pipelineSummary(
  ctx: Ctx,
  pipelineId: string,
  options: DealFilters = {},
): StageSummary[] {
  const pipeline = getPipeline(ctx, pipelineId);
  const filters = filterSql(ctx, parseInput(filterSchema, options, 'deal filters'));
  const rows = ctx.db
    .prepare(
      `SELECT stage_id, currency, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount,
         SUM(${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'))}) AS home,
         SUM(amount_cents IS NOT NULL AND
           ${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'))} IS NULL) AS unconverted
       FROM deals d WHERE ${['pipeline_id = ?', 'archived_at IS NULL', ...filters.map(([sql]) => sql)].join(' AND ')}
       GROUP BY stage_id, currency`,
    )
    .all(pipelineId, ...filters.map(([, value]) => value)) as {
    stage_id: string;
    currency: string;
    count: number;
    amount: number;
    home: number | null;
    unconverted: number;
  }[];
  const homeCurrency = defaultCurrency(ctx);
  return pipeline.stages.map((s) => {
    const totals: StageSummary['totals'] = {};
    const home = { currency: homeCurrency, amountCents: 0, weightedCents: 0, unconverted: 0 };
    for (const r of rows.filter((x) => x.stage_id === s.id)) {
      totals[r.currency] = {
        count: r.count,
        amountCents: r.amount,
        weightedCents: Math.round(r.amount * s.probability),
      };
      home.amountCents += r.home ?? 0;
      home.unconverted += r.unconverted;
    }
    home.amountCents = Math.round(home.amountCents);
    home.weightedCents = Math.round(home.amountCents * s.probability);
    return {
      stageId: s.id,
      name: s.name,
      outcome: s.outcome,
      probability: s.probability,
      totals,
      home,
    };
  });
}

/** What the public API's description is made from. */
export const dealSchemas = { create: createSchema, update: updateSchema, list: listSchema };

import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from './context.js';
import { listCustomFields, type CustomValues } from './customFields.js';
import { getStage } from './pipelines.js';
import { parseInput } from './validation.js';

/**
 * What a deal needs before it can go into a stage (like HubSpot's required deal properties
 * per stage and Salesforce validation rules), e.g. an amount and close date before
 * "Proposal", a contact before "Won". Kept in workspace_meta as {stageId: [fields]}.
 */
export const STAGE_FIELDS = ['amount', 'closeDate', 'contactId', 'companyId', 'ownerId'] as const;
const LABELS: Record<(typeof STAGE_FIELDS)[number], string> = {
  amount: 'amount',
  closeDate: 'close date',
  contactId: 'contact',
  companyId: 'company',
  ownerId: 'owner',
};
const KEY = 'stage_rules';

const field = z.union([z.enum(STAGE_FIELDS), z.string().regex(/^custom\.[a-z][a-z0-9_]{0,62}$/)]);
const rulesSchema = z.record(z.string().min(1), z.array(field).max(20));
export type StageRules = Record<string, string[]>;

export function getStageRules(ctx: Ctx): StageRules {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? {} : (JSON.parse(row.value) as StageRules);
}

export function saveStageRules(ctx: Ctx, input: unknown): StageRules {
  const v = parseInput(rulesSchema, input, 'stage rules');
  const customs = new Set(listCustomFields(ctx, 'deal').map((f) => f.key));
  const clean: StageRules = {};
  for (const [stageId, fields] of Object.entries(v)) {
    getStage(ctx, stageId);
    for (const f of fields) {
      if (f.startsWith('custom.') && !customs.has(f.slice(7))) {
        throw new SamError('VALIDATION', `There is no deal field called ${f.slice(7)}`);
      }
    }
    const unique = [...new Set(fields)];
    if (unique.length > 0) clean[stageId] = unique;
  }
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(clean));
  return clean;
}

interface DealShape {
  amountCents: number | null;
  closeDate: string | null;
  contactId: string | null;
  companyId: string | null;
  ownerId: string | null;
  custom: CustomValues;
}

/** Stops a deal going into a stage while something the stage needs is empty. */
export function checkStageRules(ctx: Ctx, deal: DealShape, stageId: string): void {
  const needs = getStageRules(ctx)[stageId];
  if (needs === undefined) return;
  const labels = new Map(listCustomFields(ctx, 'deal').map((f) => [f.key, f.label]));
  const missing = needs.flatMap((f) => {
    if (f.startsWith('custom.')) {
      const v = deal.custom[f.slice(7)];
      return v === undefined || v === '' ? [labels.get(f.slice(7)) ?? f.slice(7)] : [];
    }
    const value =
      f === 'amount'
        ? deal.amountCents
        : deal[f as Exclude<keyof DealShape, 'custom' | 'amountCents'>];
    return value === null ? [LABELS[f as (typeof STAGE_FIELDS)[number]]] : [];
  });
  if (missing.length > 0) {
    throw new SamError(
      'VALIDATION',
      `Before a deal goes into "${getStage(ctx, stageId).name}", fill in: ${missing.join(', ')}`,
    );
  }
}

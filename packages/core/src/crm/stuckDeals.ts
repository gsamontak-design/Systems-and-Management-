import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import type { Ctx } from './context.js';
import { getStage } from './pipelines.js';
import { parseInput } from './validation.js';

/**
 * Deals stuck in a stage (like Pipedrive's rotting deals and HubSpot's "days in stage"
 * alerts): each open stage can say how many days a deal may sit there. Past that, the deal
 * shows as stuck on the board, and the team is told once (a `deal.stuck` event that
 * automations can react to), until it moves.
 */
const KEY = 'stage_stuck_days';
const daysSchema = z.record(z.string().min(1), z.number().int().min(1).max(365));
export type StuckDays = Record<string, number>;

export function getStuckDays(ctx: Ctx): StuckDays {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? {} : (JSON.parse(row.value) as StuckDays);
}

export function saveStuckDays(ctx: Ctx, input: unknown): StuckDays {
  const v = parseInput(daysSchema, input, 'days in stage');
  for (const stageId of Object.keys(v)) {
    if (getStage(ctx, stageId).outcome !== 'open') {
      throw new SamError('VALIDATION', 'Only open stages can have a time limit');
    }
  }
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(v));
  return v;
}

export interface StuckDeal {
  dealId: string;
  name: string;
  stageId: string;
  stageName: string;
  /** When it went into its stage. */
  since: string;
  days: number;
  limit: number;
  ownerId: string | null;
  contactId: string | null;
}

/** Open deals that have been in their stage longer than the stage allows, longest first. */
export function stuckDeals(ctx: Ctx): StuckDeal[] {
  const limits = getStuckDays(ctx);
  const stages = Object.keys(limits);
  if (stages.length === 0) return [];
  const rows = ctx.db
    .prepare(
      `SELECT d.id, d.name, d.stage_id, s.name AS stage_name, d.owner_id, d.contact_id,
         coalesce((SELECT max(h.changed_at) FROM deal_stage_history h
                   WHERE h.deal_id = d.id AND h.to_stage_id = d.stage_id), d.created_at) AS since
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.archived_at IS NULL AND s.outcome = 'open'
         AND d.stage_id IN (${stages.map(() => '?').join(', ')})`,
    )
    .all(...stages) as {
    id: string;
    name: string;
    stage_id: string;
    stage_name: string;
    owner_id: string | null;
    contact_id: string | null;
    since: string;
  }[];
  const now = ctx.now().getTime();
  return rows
    .map((r) => ({
      dealId: r.id,
      name: r.name,
      stageId: r.stage_id,
      stageName: r.stage_name,
      since: r.since,
      days: Math.floor((now - new Date(r.since).getTime()) / 86_400_000),
      limit: limits[r.stage_id] ?? 0,
      ownerId: r.owner_id,
      contactId: r.contact_id,
    }))
    .filter((d) => d.days >= d.limit)
    .sort((a, b) => b.days - a.days || a.dealId.localeCompare(b.dealId));
}

/** Tells the team about each newly stuck deal, once per time it goes into a stage. */
export function checkStuckDeals(ctx: Ctx): number {
  let told = 0;
  for (const d of stuckDeals(ctx)) {
    const before = ctx.db
      .prepare('SELECT 1 FROM events WHERE idempotency_key = ?')
      .get(`stuck:${d.dealId}:${d.since}`);
    if (before !== undefined) continue;
    recordEvent(ctx, {
      type: 'deal.stuck',
      dealId: d.dealId,
      ...(d.contactId === null ? {} : { contactId: d.contactId }),
      source: 'system',
      properties: { dealId: d.dealId, name: d.name, stage: d.stageName, days: d.days },
      idempotencyKey: `stuck:${d.dealId}:${d.since}`,
    });
    told += 1;
  }
  return told;
}

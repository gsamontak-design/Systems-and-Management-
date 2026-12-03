import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from './context.js';
import { notFound, parseInput } from './validation.js';

export const STAGE_OUTCOMES = ['open', 'won', 'lost'] as const;
export type StageOutcome = (typeof STAGE_OUTCOMES)[number];

export interface PipelineStage {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  probability: number;
  outcome: StageOutcome;
}

export interface Pipeline {
  id: string;
  name: string;
  createdAt: string;
  archivedAt: string | null;
  stages: PipelineStage[];
}

interface PipelineRow {
  id: string;
  name: string;
  created_at: string;
  archived_at: string | null;
}

interface StageRow {
  id: string;
  pipeline_id: string;
  name: string;
  position: number;
  probability: number;
  outcome: StageOutcome;
}

const stageInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    outcome: z.enum(STAGE_OUTCOMES).optional(),
    probability: z.number().min(0).max(1).optional(),
  })
  .strict();

const pipelineInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    stages: z.array(stageInput).min(3).max(50),
  })
  .strict()
  .superRefine((v, c) => {
    const outcomes = v.stages.map((s) => s.outcome ?? 'open');
    for (const needed of STAGE_OUTCOMES) {
      if (!outcomes.includes(needed)) {
        c.addIssue({
          code: 'custom',
          path: ['stages'],
          message: `needs at least one ${needed} stage`,
        });
      }
    }
    const names = v.stages.map((s) => s.name.toLowerCase());
    if (new Set(names).size !== names.length) {
      c.addIssue({ code: 'custom', path: ['stages'], message: 'stage names must be unique' });
    }
    v.stages.forEach((s, i) => {
      const o = s.outcome ?? 'open';
      if (s.probability !== undefined && o !== 'open' && s.probability !== (o === 'won' ? 1 : 0)) {
        c.addIssue({
          code: 'custom',
          path: ['stages', i, 'probability'],
          message: `a ${o} stage has probability ${o === 'won' ? 1 : 0}`,
        });
      }
    });
  });

export type PipelineInput = z.input<typeof pipelineInput>;

export const DEFAULT_PIPELINE: PipelineInput = {
  name: 'Sales pipeline',
  stages: [
    { name: 'New', probability: 0.1 },
    { name: 'Qualified', probability: 0.3 },
    { name: 'Proposal', probability: 0.6 },
    { name: 'Negotiation', probability: 0.8 },
    { name: 'Won', outcome: 'won' },
    { name: 'Lost', outcome: 'lost' },
  ],
};

function stageFromRow(r: StageRow): PipelineStage {
  return {
    id: r.id,
    pipelineId: r.pipeline_id,
    name: r.name,
    position: r.position,
    probability: r.probability,
    outcome: r.outcome,
  };
}

/** Open stages without a probability get evenly spaced ones between 0 and 1, in order. */
function defaultProbability(stages: PipelineInput['stages'], index: number): number {
  const stage = stages[index];
  const outcome = stage?.outcome ?? 'open';
  if (outcome === 'won') return 1;
  if (outcome === 'lost') return 0;
  if (stage?.probability !== undefined) return stage.probability;
  const openStages = stages.filter((s) => (s.outcome ?? 'open') === 'open');
  const openIndex = stages.slice(0, index).filter((s) => (s.outcome ?? 'open') === 'open').length;
  return Math.round(((openIndex + 1) / (openStages.length + 1)) * 100) / 100;
}

export function createPipeline(ctx: Ctx, input: PipelineInput): Pipeline {
  const v = parseInput(pipelineInput, input, 'pipeline');
  const taken = ctx.db.prepare('SELECT id FROM pipelines WHERE name = ?').get(v.name) as
    { id: string } | undefined;
  if (taken !== undefined) {
    throw new SamError('CONFLICT', `A pipeline called "${v.name}" already exists`, {
      details: { existingId: taken.id },
    });
  }
  const id = ctx.newId();
  const insertStage = ctx.db.prepare(
    `INSERT INTO pipeline_stages (id, pipeline_id, name, position, probability, outcome)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  ctx.db.transaction(() => {
    ctx.db
      .prepare('INSERT INTO pipelines (id, name, created_at, archived_at) VALUES (?, ?, ?, NULL)')
      .run(id, v.name, timestamp(ctx));
    v.stages.forEach((s, i) => {
      insertStage.run(
        ctx.newId(),
        id,
        s.name,
        i,
        defaultProbability(v.stages, i),
        s.outcome ?? 'open',
      );
    });
  })();
  return getPipeline(ctx, id);
}

export function getPipeline(ctx: Ctx, id: string): Pipeline {
  const row = ctx.db.prepare('SELECT * FROM pipelines WHERE id = ?').get(id) as
    PipelineRow | undefined;
  if (row === undefined) throw notFound('Pipeline', id);
  const stages = ctx.db
    .prepare('SELECT * FROM pipeline_stages WHERE pipeline_id = ? ORDER BY position')
    .all(id) as StageRow[];
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    stages: stages.map(stageFromRow),
  };
}

export function listPipelines(ctx: Ctx): Pipeline[] {
  const rows = ctx.db
    .prepare('SELECT id FROM pipelines WHERE archived_at IS NULL ORDER BY id')
    .all() as { id: string }[];
  return rows.map((r) => getPipeline(ctx, r.id));
}

export function getStage(ctx: Ctx, id: string): PipelineStage {
  const row = ctx.db.prepare('SELECT * FROM pipeline_stages WHERE id = ?').get(id) as
    StageRow | undefined;
  if (row === undefined) throw notFound('Pipeline stage', id);
  return stageFromRow(row);
}

/** The first active pipeline, creating the standard sales pipeline if there is none. */
export function ensureDefaultPipeline(ctx: Ctx): Pipeline {
  const first = listPipelines(ctx)[0];
  return first ?? createPipeline(ctx, DEFAULT_PIPELINE);
}

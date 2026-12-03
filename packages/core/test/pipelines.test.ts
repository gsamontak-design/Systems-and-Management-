import { describe, expect, it } from 'vitest';
import {
  createPipeline,
  DEFAULT_PIPELINE,
  ensureDefaultPipeline,
  getPipeline,
  getStage,
  listPipelines,
} from '../src/crm/pipelines.js';
import { makeCtx } from './helpers.js';

describe('pipelines', () => {
  it('creates the default pipeline once', () => {
    const ctx = makeCtx();
    const p = ensureDefaultPipeline(ctx);
    expect(p.name).toBe('Sales pipeline');
    expect(p.stages.map((s) => [s.name, s.position, s.probability, s.outcome])).toEqual([
      ['New', 0, 0.1, 'open'],
      ['Qualified', 1, 0.3, 'open'],
      ['Proposal', 2, 0.6, 'open'],
      ['Negotiation', 3, 0.8, 'open'],
      ['Won', 4, 1, 'won'],
      ['Lost', 5, 0, 'lost'],
    ]);
    expect(ensureDefaultPipeline(ctx).id).toBe(p.id);
    expect(listPipelines(ctx)).toHaveLength(1);
    expect(getStage(ctx, p.stages[0]?.id ?? '')).toEqual(p.stages[0]);
  });

  it('spaces missing open-stage probabilities evenly', () => {
    const ctx = makeCtx();
    const p = createPipeline(ctx, {
      name: 'Renewals',
      stages: [
        { name: 'Due' },
        { name: 'Contacted' },
        { name: 'Committed', probability: 0.9 },
        { name: 'Renewed', outcome: 'won' },
        { name: 'Churned', outcome: 'lost' },
      ],
    });
    expect(p.stages.map((s) => s.probability)).toEqual([0.25, 0.5, 0.9, 1, 0]);
    expect(getPipeline(ctx, p.id)).toEqual(p);
  });

  it.each([
    ['too few stages', { name: 'X', stages: [{ name: 'A' }, { name: 'W', outcome: 'won' }] }],
    [
      'no lost stage',
      { name: 'X', stages: [{ name: 'A' }, { name: 'B' }, { name: 'W', outcome: 'won' }] },
    ],
    [
      'duplicate stage names',
      {
        name: 'X',
        stages: [
          { name: 'A' },
          { name: 'a' },
          { name: 'W', outcome: 'won' },
          { name: 'L', outcome: 'lost' },
        ],
      },
    ],
    [
      'a won stage below 100%',
      {
        name: 'X',
        stages: [
          { name: 'A' },
          { name: 'W', outcome: 'won', probability: 0.5 },
          { name: 'L', outcome: 'lost' },
        ],
      },
    ],
    [
      'a lost stage above 0%',
      {
        name: 'X',
        stages: [
          { name: 'A' },
          { name: 'W', outcome: 'won' },
          { name: 'L', outcome: 'lost', probability: 0.1 },
        ],
      },
    ],
    ['a blank name', { ...DEFAULT_PIPELINE, name: ' ' }],
  ])('rejects %s', (_label, input) => {
    const ctx = makeCtx();
    expect(() => createPipeline(ctx, input as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('accepts explicit 1 and 0 on won and lost stages', () => {
    const ctx = makeCtx();
    const p = createPipeline(ctx, {
      name: 'X',
      stages: [
        { name: 'A' },
        { name: 'W', outcome: 'won', probability: 1 },
        { name: 'L', outcome: 'lost', probability: 0 },
      ],
    });
    expect(p.stages.map((s) => s.probability)).toEqual([0.5, 1, 0]);
  });

  it('rejects a duplicate pipeline name and missing ids', () => {
    const ctx = makeCtx();
    const p = ensureDefaultPipeline(ctx);
    expect(() => createPipeline(ctx, DEFAULT_PIPELINE)).toThrow(
      expect.objectContaining({ code: 'CONFLICT', details: { existingId: p.id } }),
    );
    expect(() => getPipeline(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => getStage(ctx, 'missing')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('hides archived pipelines and creates a new default if all are archived', () => {
    const ctx = makeCtx();
    const p = ensureDefaultPipeline(ctx);
    ctx.db
      .prepare("UPDATE pipelines SET archived_at = '2026-12-03T00:00:00.000Z', name = 'Old'")
      .run();
    expect(listPipelines(ctx)).toEqual([]);
    expect(ensureDefaultPipeline(ctx).id).not.toBe(p.id);
  });
});

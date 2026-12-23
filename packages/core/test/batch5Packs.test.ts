import { describe, expect, it } from 'vitest';
import {
  addPack,
  builtInActions,
  createDeal,
  createTemplate,
  ensureDefaultPipeline,
  listCustomFields,
  listPacks,
  listPipelines,
  listTemplates,
  listWorkflows,
  registerEmailActions,
  removePack,
  setWorkflowStatus,
  updateTemplate,
  type Ctx,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const registry = builtInActions();
registerEmailActions(registry, { send: () => Promise.resolve({ providerMessageId: 'x' }) });

const all = (ctx: Ctx) => [
  ...(['contact', 'company', 'deal'] as const).flatMap((t) =>
    listCustomFields(ctx, t).map((f) => f.key),
  ),
  ...listPipelines(ctx).map((p) => p.name),
  ...listTemplates(ctx).map((t) => t.name),
  ...listWorkflows(ctx).map((w) => w.name),
];

describe('starter packs', () => {
  it('each can be looked at, added, added again and taken out', () => {
    for (const { id, items } of listPacks(makeCtx())) {
      const ctx = makeCtx();
      ensureDefaultPipeline(ctx);
      const before = all(ctx);
      expect(items.every((i) => i.state === 'new' && i.text !== '' && !i.text.includes('{{'))).toBe(
        true,
      );
      expect(addPack(ctx, registry, id)).toEqual({ added: items.length });
      // Nothing runs by itself.
      expect(listWorkflows(ctx).every((w) => w.status === 'draft')).toBe(true);
      expect(
        JSON.stringify(ctx.db.prepare('SELECT definition FROM workflow_versions').all()),
      ).not.toContain('{{template:');
      const after = all(ctx);
      expect(addPack(ctx, registry, id)).toEqual({ added: 0 });
      expect(all(ctx)).toEqual(after);
      expect(listPacks(ctx).find((p) => p.id === id)).toMatchObject({ added: true });
      expect(removePack(ctx, id)).toEqual({ removed: items.length, kept: [] });
      expect(all(ctx)).toEqual(before);
    }
  });

  it('all fit next to each other', () => {
    const ctx = makeCtx();
    const packs = listPacks(ctx);
    for (const p of packs) expect(addPack(ctx, registry, p.id).added).toBe(p.items.length);
  });

  it('leaves what is yours alone, and keeps what is used', () => {
    const ctx = makeCtx();
    ensureDefaultPipeline(ctx);
    const mine = createTemplate(ctx, {
      name: 'Trades: how did we do?',
      subject: 'Mine',
      body: 'Hi',
    });
    expect(listPacks(ctx)[0]?.items.find((i) => i.name === mine.name)?.state).toBe('yours');
    addPack(ctx, registry, 'trades');
    const jobs = listPipelines(ctx).find((p) => p.name === 'Jobs');
    createDeal(ctx, {
      name: 'Boiler',
      pipelineId: jobs?.id,
      stageId: jobs?.stages[0]?.id,
      custom: { job_address: '1 Main St' },
    });
    const [first, second] = listWorkflows(ctx);
    setWorkflowStatus(ctx, registry, second?.id ?? '', 'active');
    ctx.advance(1000);
    const { kept, removed } = removePack(ctx, 'trades');
    expect(removed).toBeGreaterThan(0);
    expect(kept.map((k) => k.why)).toEqual(
      expect.arrayContaining([
        'it is or was switched on',
        'there are deals or rules in it',
        'it is filled in on some records',
      ]),
    );
    expect(listTemplates(ctx).map((t) => t.id)).toContain(mine.id);
    expect(first).toBeDefined();
    // Added again: only what went comes back.
    expect(addPack(ctx, registry, 'trades').added).toBe(removed);
  });

  it('keeps an email you changed and your only pipeline', () => {
    const ctx = makeCtx();
    addPack(ctx, registry, 'salon');
    const t = listTemplates(ctx)[0];
    ctx.advance(1000);
    updateTemplate(ctx, t?.id ?? '', { subject: 'My own words' });
    expect(removePack(ctx, 'salon').kept).toEqual([
      { name: t?.name, why: 'you changed it' },
      { name: 'Packages and events', why: 'it is your only pipeline' },
    ]);
    expect(() => addPack(ctx, registry, 'nope')).toThrow(/no such/);
  });
});

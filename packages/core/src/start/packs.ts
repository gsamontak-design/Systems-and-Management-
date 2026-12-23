import { SamError } from '../errors.js';
import { recipeToWorkflow, type Recipe } from '../ai/recipes.js';
import { createTemplate, deleteTemplate } from '../channels/templates.js';
import type { Ctx } from '../crm/context.js';
import { defineCustomField } from '../crm/customFields.js';
import { customFieldUses, deleteCustomField } from '../crm/fieldUses.js';
import { createPipeline, listPipelines } from '../crm/pipelines.js';
import { inUse } from '../moves/move.js';
import { audit } from '../team/audit.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { createWorkflow, deleteWorkflow } from '../workflows/store.js';
import { liveDefinitions } from '../workflows/uses.js';
import { STARTER_PACKS, type StarterPack } from './starterPacks.js';

/**
 * Starter packs: what a kind of business usually sets up first. Nothing in a pack does anything
 * by itself: the automations come switched off. SAM remembers what each pack added, so adding it
 * again adds nothing twice, and it can be taken out while it is not used.
 */
export type PackItemKind = 'field' | 'pipeline' | 'template' | 'automation';
export interface PackItem {
  kind: PackItemKind;
  name: string;
  /** More about it, in plain words. */
  text: string;
  /** "yours": something of this name was here before, so the pack leaves it alone. */
  state: 'new' | 'added' | 'yours';
}
export interface PackInfo {
  id: string;
  name: string;
  text: string;
  /** Whether anything of it was added. */
  added: boolean;
  items: PackItem[];
}

const WHERE: Record<string, string> = { contact: 'people', company: 'companies', deal: 'deals' };
const TYPES: Record<string, string> = {
  text: 'text',
  number: 'number',
  boolean: 'yes or no',
  date: 'date',
  select: 'choice',
};
const fieldKey = (f: { objectType: string; key: string }) => `${f.objectType}.${f.key}`;

/** What has this name in SAM now. */
function there(ctx: Ctx, kind: PackItemKind, item: string): string | undefined {
  if (kind === 'field') {
    const [type, key] = item.split('.');
    return ctx.db
      .prepare('SELECT id FROM custom_field_defs WHERE object_type = ? AND key = ?')
      .pluck()
      .get(type, key) as string | undefined;
  }
  const table = { pipeline: 'pipelines', template: 'email_templates', automation: 'workflows' }[
    kind
  ];
  return ctx.db.prepare(`SELECT id FROM ${table} WHERE name = ?`).pluck().get(item) as
    string | undefined;
}
const TABLE: Record<PackItemKind, string> = {
  field: 'custom_field_defs',
  pipeline: 'pipelines',
  template: 'email_templates',
  automation: 'workflows',
};

/** What the pack added and is still there, whatever it is called now. */
function added(ctx: Ctx, pack: string, kind: PackItemKind, item: string): string | undefined {
  return ctx.db
    .prepare(
      `SELECT p.record_id FROM starter_pack_items p JOIN ${TABLE[kind]} t ON t.id = p.record_id
       WHERE p.pack = ? AND p.kind = ? AND p.item = ?`,
    )
    .pluck()
    .get(pack, kind, item) as string | undefined;
}

/** An email's blanks as people read them. */
const inWords = (email: string) =>
  email
    .replace('{{firstName | there}}', '[first name]')
    .replace('{{business.name}}', '[your business]');

function packOf(id: string): StarterPack {
  const pack = STARTER_PACKS.find((p) => p.id === id);
  if (pack === undefined) throw new SamError('NOT_FOUND', 'There is no such starter pack');
  return pack;
}

export function listPacks(ctx: Ctx): PackInfo[] {
  return STARTER_PACKS.map((p) => {
    const state = (kind: PackItemKind, item: string): PackItem['state'] =>
      added(ctx, p.id, kind, item) !== undefined
        ? 'added'
        : there(ctx, kind, item) === undefined
          ? 'new'
          : 'yours';
    const items: PackItem[] = [
      ...p.fields.map((f) => ({
        kind: 'field' as const,
        name: f.label,
        text: `For ${WHERE[f.objectType] ?? f.objectType}: ${f.options?.join(', ') ?? TYPES[f.type] ?? f.type}`,
        state: state('field', fieldKey(f)),
      })),
      {
        kind: 'pipeline',
        name: p.pipeline.name,
        text: p.pipeline.stages.map((s) => s.name).join(' > '),
        state: state('pipeline', p.pipeline.name),
      },
      ...p.templates.map((t) => ({
        kind: 'template' as const,
        name: t.name,
        text: inWords(`${t.subject}\n\n${t.body}`),
        state: state('template', t.name),
      })),
      ...p.automations.map((a) => ({
        kind: 'automation' as const,
        name: a.name,
        text: a.text,
        state: state('automation', a.name),
      })),
    ];
    return {
      id: p.id,
      name: p.name,
      text: p.text,
      added: items.some((i) => i.state === 'added'),
      items,
    };
  });
}

/** Adds what is not there yet. Something of yours with the same name stays as it is. */
export function addPack(ctx: Ctx, registry: ActionRegistry, id: string): { added: number } {
  const pack = packOf(id);
  return ctx.db.transaction(() => {
    let count = 0;
    const add = (kind: PackItemKind, item: string, make: () => { id: string }) => {
      if (added(ctx, id, kind, item) !== undefined || there(ctx, kind, item) !== undefined) return;
      ctx.db
        .prepare(
          `INSERT INTO starter_pack_items (pack, kind, item, record_id) VALUES (?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET record_id = excluded.record_id`,
        )
        .run(id, kind, item, make().id);
      count += 1;
    };
    for (const f of pack.fields) add('field', fieldKey(f), () => defineCustomField(ctx, f));
    add('pipeline', pack.pipeline.name, () => createPipeline(ctx, pack.pipeline));
    for (const t of pack.templates) add('template', t.name, () => createTemplate(ctx, t));
    for (const a of pack.automations) {
      add('automation', a.name, () =>
        createWorkflow(ctx, registry, {
          name: a.name,
          definition: recipeToWorkflow(ctx, withTemplates(ctx, id, a), registry),
        }),
      );
    }
    if (count > 0) {
      audit(ctx, {
        action: 'starter_pack.added',
        summary: `Added the starter pack “${pack.name}” (${String(count)} things)`,
      });
    }
    return { added: count };
  })();
}

/** Puts the real ids of the pack's emails into an automation. */
const withTemplates = (ctx: Ctx, pack: string, recipe: Recipe): Recipe =>
  JSON.parse(
    JSON.stringify(recipe).replace(/\{\{template:([^}]+)\}\}/g, (_, name: string) => {
      return added(ctx, pack, 'template', name) ?? there(ctx, 'template', name) ?? '';
    }),
  ) as Recipe;

export interface RemovedPack {
  removed: number;
  /** What stays, and why. */
  kept: { name: string; why: string }[];
}

/** Takes out what the pack added, except what is used or was changed since. */
export function removePack(ctx: Ctx, id: string): RemovedPack {
  const pack = packOf(id);
  return ctx.db.transaction(() => {
    const kept: RemovedPack['kept'] = [];
    let removed = 0;
    // What uses something goes before it.
    for (const kind of ['automation', 'template', 'pipeline', 'field'] as const) {
      const items = ctx.db
        .prepare('SELECT item, record_id FROM starter_pack_items WHERE pack = ? AND kind = ?')
        .all(id, kind) as { item: string; record_id: string }[];
      for (const { item, record_id: record } of items) {
        const gone = added(ctx, id, kind, item) === undefined;
        const why = gone ? null : whyKept(ctx, kind, record);
        if (why !== null) {
          kept.push({ name: nameOf(ctx, kind, record), why });
          continue;
        }
        if (!gone) {
          remove(ctx, kind, record);
          removed += 1;
        }
        ctx.db
          .prepare('DELETE FROM starter_pack_items WHERE pack = ? AND kind = ? AND item = ?')
          .run(id, kind, item);
      }
    }
    audit(ctx, {
      action: 'starter_pack.removed',
      summary: `Took out the starter pack “${pack.name}” (${String(removed)} things, ${String(kept.length)} kept)`,
    });
    return { removed, kept };
  })();
}

const nameOf = (ctx: Ctx, kind: PackItemKind, id: string) =>
  ctx.db
    .prepare(`SELECT ${kind === 'field' ? 'label' : 'name'} FROM ${TABLE[kind]} WHERE id = ?`)
    .pluck()
    .get(id) as string;

function whyKept(ctx: Ctx, kind: PackItemKind, id: string): string | null {
  if (kind === 'automation') {
    const w = ctx.db
      .prepare('SELECT status, current_version FROM workflows WHERE id = ?')
      .get(id) as { status: string; current_version: number };
    if (w.status !== 'draft') return 'it is or was switched on';
    return w.current_version > 1 ? 'you changed it' : null;
  }
  if (kind === 'template') {
    const changed = ctx.db
      .prepare('SELECT updated_at <> created_at FROM email_templates WHERE id = ?')
      .pluck()
      .get(id);
    if (changed === 1) return 'you changed it';
    return inUse(ctx, 'email_templates', id) || mentioned(ctx, id) ? 'it is used' : null;
  }
  if (kind === 'pipeline') {
    if (listPipelines(ctx).length === 1) return 'it is your only pipeline';
    return inUse(ctx, 'pipelines', id) || stagesUsed(ctx, id)
      ? 'there are deals or rules in it'
      : null;
  }
  const { uses, records } = customFieldUses(ctx, id);
  if (records > 0) return 'it is filled in on some records';
  return uses.length > 0 ? `it is used in ${uses.map((u) => `“${u.name}”`).join(', ')}` : null;
}

const mentioned = (ctx: Ctx, id: string) =>
  liveDefinitions(ctx).some((w) => JSON.stringify(w.definition).includes(id));

const stagesUsed = (ctx: Ctx, pipeline: string) => {
  const stages = ctx.db
    .prepare('SELECT id FROM pipeline_stages WHERE pipeline_id = ?')
    .pluck()
    .all(pipeline) as string[];
  return stages.some((s) => inUse(ctx, 'pipeline_stages', s) || mentioned(ctx, s));
};

function remove(ctx: Ctx, kind: PackItemKind, id: string): void {
  if (kind === 'automation') deleteWorkflow(ctx, id);
  else if (kind === 'template') deleteTemplate(ctx, id);
  else if (kind === 'field') deleteCustomField(ctx, id);
  else {
    ctx.db.prepare('DELETE FROM pipeline_stages WHERE pipeline_id = ?').run(id);
    ctx.db.prepare('DELETE FROM pipelines WHERE id = ?').run(id);
  }
}

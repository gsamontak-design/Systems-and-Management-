import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields, type CustomValues } from '../crm/customFields.js';
import { notFound, parseInput } from '../crm/validation.js';

/**
 * A plan that adapts: rules like "when the room is a kitchen, add these steps" change a
 * ticket's checklist as facts arrive. When a rule starts to fit, its steps are added; when it
 * no longer fits, the ones nobody ticked are taken out again. Ticked steps always stay, and a
 * step someone removed by hand does not come back.
 */
export const PLAN_CHECKS = ['is', 'filled', 'empty', 'over', 'under'] as const;
const condition = z
  .object({
    /** "type", "priority", "step" (the text of a ticked step) or "custom.<key>". */
    fact: z.string().regex(/^(type|priority|step|custom\.[a-z][a-z0-9_]*)$/),
    how: z.enum(PLAN_CHECKS),
    /** A kind's id, a priority, a step's text or what is in the field ("true" for a tick box). */
    value: z.string().trim().max(300),
  })
  .strict()
  .refine((c) => c.how === 'filled' || c.how === 'empty' || c.value !== '', 'needs a value')
  .refine((c) => c.how === 'is' || c.fact.startsWith('custom.'), 'can only be compared');
export type PlanCondition = z.infer<typeof condition>;

const ruleSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** All of them must be true. */
    conditions: z.array(condition).min(1).max(5),
    steps: z.array(z.string().trim().min(1).max(300)).min(1).max(30),
  })
  .strict();
export type PlanRuleInput = z.input<typeof ruleSchema>;
export interface PlanRule {
  id: string;
  name: string;
  conditions: PlanCondition[];
  steps: string[];
}
interface RuleRow {
  id: string;
  name: string;
  conditions: string;
  steps: string;
}

export const MAX_STEPS = 100;

function allRules(ctx: Ctx): PlanRule[] {
  return (
    ctx.db
      .prepare('SELECT id, name, conditions, steps FROM ticket_plan_rules ORDER BY name, id')
      .all() as RuleRow[]
  ).map((r) => ({
    ...r,
    conditions: JSON.parse(r.conditions) as PlanCondition[],
    steps: JSON.parse(r.steps) as string[],
  }));
}

/** The rules, without those about a field the person asking may not see. */
export function listPlanRules(ctx: Ctx): PlanRule[] {
  const known = new Set(listCustomFields(ctx, 'ticket').map((f) => `custom.${f.key}`));
  return allRules(ctx).filter((r) =>
    r.conditions.every((c) => !c.fact.startsWith('custom.') || known.has(c.fact)),
  );
}

/** Makes a rule, or changes one. Tickets follow it from the next time something on them changes. */
export function savePlanRule(ctx: Ctx, input: PlanRuleInput, id?: string): PlanRule {
  const v = parseInput(ruleSchema, input, 'plan rule');
  if (id !== undefined && !allRules(ctx).some((r) => r.id === id)) throw notFound('Rule', id);
  const fields = new Map(listCustomFields(ctx, 'ticket').map((f) => [`custom.${f.key}`, f]));
  for (const c of v.conditions) {
    const def = fields.get(c.fact);
    if (c.fact.startsWith('custom.') && def === undefined) {
      throw new SamError('VALIDATION', 'One of those details is gone. Open the page again.');
    }
    if (
      (c.how === 'over' || c.how === 'under') &&
      def?.type !== 'date' &&
      (def?.type !== 'number' || !Number.isFinite(Number(c.value)))
    ) {
      throw new SamError('VALIDATION', 'Only numbers and dates can be over or under something');
    }
    if (
      c.fact === 'type' &&
      ctx.db.prepare('SELECT 1 FROM ticket_types WHERE id = ?').get(c.value) === undefined
    ) {
      throw notFound('Kind of ticket', c.value);
    }
  }
  const taken = allRules(ctx).some(
    (r) => r.id !== id && r.name.toLowerCase() === v.name.toLowerCase(),
  );
  if (taken) throw new SamError('CONFLICT', `There is already a rule called “${v.name}”`);
  const rule = { ...v, id: id ?? ctx.newId() };
  ctx.db
    .prepare(
      `INSERT INTO ticket_plan_rules (id, name, conditions, steps, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, conditions = excluded.conditions,
         steps = excluded.steps`,
    )
    .run(
      rule.id,
      rule.name,
      JSON.stringify(rule.conditions),
      JSON.stringify(rule.steps),
      timestamp(ctx),
    );
  return rule;
}

/** Steps it already added stay on their tickets. */
export function deletePlanRule(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM ticket_plan_rules WHERE id = ?').run(id).changes === 0) {
    throw notFound('Rule', id);
  }
}

interface Facts {
  type: string | null;
  priority: string;
  custom: CustomValues;
  /** What is ticked, in small letters. */
  done: ReadonlySet<string>;
}

export function planFits(rule: Pick<PlanRule, 'conditions'>, facts: Facts): boolean {
  return rule.conditions.every(({ fact, how, value }) => {
    if (fact === 'type') return facts.type === value;
    if (fact === 'priority') return facts.priority === value;
    if (fact === 'step') return facts.done.has(value.toLowerCase());
    const has = facts.custom[fact.slice('custom.'.length)];
    const empty = has === undefined || has === '';
    if (how === 'empty') return empty;
    if (empty) return false;
    if (how === 'filled') return true;
    if (how === 'is') return String(has).trim().toLowerCase() === value.toLowerCase();
    // Dates are text like 2026-12-31, which sorts by itself.
    const than = typeof has === 'number' ? Number(value) : value;
    return how === 'over' ? has > than : has < than;
  });
}

/** Brings a ticket's checklist in line with the rules. Called after anything on it changes. */
export function adaptTicketPlan(ctx: Ctx, ticketId: string): void {
  const rules = allRules(ctx);
  if (rules.length === 0) return;
  const t = ctx.db
    .prepare('SELECT type_id, priority, status, custom FROM tickets WHERE id = ?')
    .get(ticketId) as {
    type_id: string | null;
    priority: string;
    status: string;
    custom: string;
  };
  // What was done to solve it stays as it was.
  if (t.status === 'solved' || t.status === 'closed') return;
  const steps = ctx.db
    .prepare('SELECT text, position, done_at FROM ticket_steps WHERE ticket_id = ?')
    .all(ticketId) as { text: string; position: number; done_at: string | null }[];
  const facts: Facts = {
    type: t.type_id,
    priority: t.priority,
    custom: JSON.parse(t.custom) as CustomValues,
    done: new Set(steps.filter((s) => s.done_at !== null).map((s) => s.text.toLowerCase())),
  };
  const on = new Set(
    ctx.db
      .prepare('SELECT rule_id FROM ticket_plan_on WHERE ticket_id = ?')
      .pluck()
      .all(ticketId) as string[],
  );
  const there = new Set(steps.map((s) => s.text.toLowerCase()));
  let last = Math.max(0, ...steps.map((s) => s.position));
  const add = ctx.db.prepare(
    'INSERT INTO ticket_steps (id, ticket_id, text, position, rule_id) VALUES (?, ?, ?, ?, ?)',
  );
  ctx.db.transaction(() => {
    // Taking out comes first, so a step two rules share is put back by the one that fits now.
    for (const r of rules.filter((x) => on.has(x.id) && !planFits(x, facts))) {
      const gone = ctx.db
        .prepare(
          `DELETE FROM ticket_steps WHERE ticket_id = ? AND rule_id = ? AND done_at IS NULL
           RETURNING text`,
        )
        .pluck()
        .all(ticketId, r.id) as string[];
      for (const text of gone) there.delete(text.toLowerCase());
      ctx.db
        .prepare('DELETE FROM ticket_plan_on WHERE ticket_id = ? AND rule_id = ?')
        .run(ticketId, r.id);
    }
    for (const r of rules.filter((x) => !on.has(x.id) && planFits(x, facts))) {
      ctx.db
        .prepare('INSERT INTO ticket_plan_on (ticket_id, rule_id) VALUES (?, ?)')
        .run(ticketId, r.id);
      for (const text of r.steps) {
        if (there.has(text.toLowerCase()) || there.size >= MAX_STEPS) continue;
        there.add(text.toLowerCase());
        last += 1;
        add.run(ctx.newId(), ticketId, text, last, r.id);
      }
    }
  })();
}

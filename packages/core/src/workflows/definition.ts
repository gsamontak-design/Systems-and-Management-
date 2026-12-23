import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { compileFilter } from '../crm/filters.js';
import { listCustomFields } from '../crm/customFields.js';
import { parseInput } from '../crm/validation.js';
import type { ActionRegistry } from './actions.js';
import { dateTrigger, scheduleTrigger, waitUntilSettings } from './schedule.js';
import { eventCount, eventRules } from './eventRules.js';
import { feedTrigger } from './feedItems.js';
import { missingShared } from './sharedValues.js';
import { BRANCH_OPS } from './branch.js';

/**
 * A workflow is plain JSON: a trigger, then a graph of steps. The drag-and-drop canvas and
 * the local AI both produce this same format, and nothing runs until it passes every check.
 *
 * Step types, in plain words:
 *   action          do something (update the contact, create a deal, send an email...)
 *   wait            wait a while
 *   wait_until      wait until a date: a fixed one, or a date in the person's record
 *   condition       "if / otherwise", using the same filters as segments
 *   wait_for_event  wait until they do something (open, click, buy), or give up after a while
 *   split           A/B test: send people down different paths by percentage
 *   approval        wait for a person to say yes or no (e.g. before a big discount goes out)
 *   branch          choose a path by a value, e.g. what an AI step decided (like a switch)
 */
const MAX_NODES = 200;
const MAX_WAIT_MINUTES = 365 * 24 * 60;

const nodeId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'ids are lowercase letters, digits, - or _');
const nextId = nodeId.nullable();
const ui = z.object({ x: z.number(), y: z.number() }).strict().optional();
const label = z.string().trim().min(1).max(100).optional();

export const durationSchema = z
  .object({
    days: z.number().int().min(0).max(365).optional(),
    hours: z.number().int().min(0).max(1000).optional(),
    minutes: z.number().int().min(0).max(100_000).optional(),
  })
  .strict()
  .refine((d) => {
    const m = durationMinutes(d);
    return m > 0 && m <= MAX_WAIT_MINUTES;
  }, 'must be between 1 minute and 365 days');
export type Duration = z.infer<typeof durationSchema>;

export function durationMinutes(d: {
  days?: number | undefined;
  hours?: number | undefined;
  minutes?: number | undefined;
}): number {
  return (d.days ?? 0) * 1440 + (d.hours ?? 0) * 60 + (d.minutes ?? 0);
}

const eventPattern = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*(\.([a-z][a-z0-9_]*|\*)){1,3}$/,
    'must look like "form.submitted" or "email.*"',
  );

const actionNode = z
  .object({
    id: nodeId,
    type: z.literal('action'),
    action: z.string().min(1),
    params: z.record(z.string(), z.unknown()).optional(),
    next: nextId,
    /**
     * Where to go if the step still fails after its tries (like n8n's error output); the
     * error is {{steps.<id>.error}}. Left out, a failure ends the run.
     */
    onError: nextId.optional(),
    /** False when an owner lets this step send words the AI wrote without an OK (see aiReview.ts). */
    aiReview: z.boolean().optional(),
    label,
    ui,
  })
  .strict();
const waitNode = z
  .object({
    id: nodeId,
    type: z.literal('wait'),
    duration: durationSchema,
    next: nextId,
    label,
    ui,
  })
  .strict();
const waitUntilNode = z
  .object({
    id: nodeId,
    type: z.literal('wait_until'),
    ...waitUntilSettings,
    next: nextId,
    label,
    ui,
  })
  .strict()
  .refine((n) => (n.date === undefined) !== (n.field === undefined), {
    error: 'needs either a date or a date field',
    path: ['date'],
  });
const conditionNode = z
  .object({
    id: nodeId,
    type: z.literal('condition'),
    filter: z.unknown(),
    yes: nextId,
    no: nextId,
    label,
    ui,
  })
  .strict();
const waitForEventNode = z
  .object({
    id: nodeId,
    type: z.literal('wait_for_event'),
    eventType: eventPattern,
    within: durationSchema,
    happened: nextId,
    timeout: nextId,
    label,
    ui,
  })
  .strict();
const splitNode = z
  .object({
    id: nodeId,
    type: z.literal('split'),
    branches: z
      .array(z.object({ label, weight: z.number().int().min(1).max(100), next: nextId }).strict())
      .min(2)
      .max(5),
    label,
    ui,
  })
  .strict()
  .refine((n) => n.branches.reduce((sum, b) => sum + b.weight, 0) === 100, {
    error: 'split weights must add up to 100',
    path: ['branches'],
  });

const branchNode = z
  .object({
    id: nodeId,
    type: z.literal('branch'),
    /** The value to look at, with {{tags}}, e.g. "{{steps.s1.category}}". */
    value: z.string().trim().min(1).max(500),
    cases: z
      .array(
        z
          .object({
            op: z.enum(BRANCH_OPS),
            compare: z.string().max(200).optional(),
            label,
            next: nextId,
          })
          .strict(),
      )
      .min(1)
      .max(10),
    /** Where to go when no rule matches. */
    otherwise: nextId,
    label,
    ui,
  })
  .strict();

const approvalNode = z
  .object({
    id: nodeId,
    type: z.literal('approval'),
    /** What the person is asked, e.g. "Send Ann the 20% offer?" */
    question: z.string().trim().min(1).max(300),
    /** If nobody answers in time, the "rejected" path is taken. Default 7 days. */
    within: durationSchema.optional(),
    approved: nextId,
    rejected: nextId,
    label,
    ui,
  })
  .strict();

const nodeSchema = z.union([
  actionNode,
  waitNode,
  waitUntilNode,
  conditionNode,
  waitForEventNode,
  splitNode,
  approvalNode,
  branchNode,
]);

const triggerSchema = z.union([
  z
    .object({
      type: z.literal('event'),
      eventType: eventPattern,
      /** Only events whose properties equal these values. */
      where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      /** Only when these details of it fit, e.g. the page's address contains "/prices". */
      rules: eventRules.optional(),
      /** Only once it has happened this often to the same person. */
      atLeast: eventCount.optional(),
    })
    .strict(),
  z.object({ type: z.literal('manual') }).strict(),
  scheduleTrigger,
  dateTrigger,
  feedTrigger,
]);

export const definitionSchema = z
  .object({
    trigger: triggerSchema,
    entry: nodeId,
    nodes: z.array(nodeSchema).min(1).max(MAX_NODES),
    /** Allow the same contact to go through again after finishing. Needs a cooldown. */
    reenroll: z.object({ after: durationSchema }).strict().optional(),
    /** Contacts leave the workflow as soon as they match this filter (the goal). */
    exitWhen: z.unknown().optional(),
    /**
     * Contacts also leave as soon as one of these happens to them after they joined, like
     * a sequence that stops when the person replies ("email.replied", "sms.received").
     */
    exitOn: z.array(eventPattern).min(1).max(20).optional(),
    /** For people reading the canvas: notes, and named frames around steps. Neither runs. */
    notes: z
      .array(
        z
          .object({
            id: nodeId,
            text: z.string().trim().min(1).max(1000),
            ui: z.object({ x: z.number(), y: z.number() }).strict(),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    groups: z
      .array(
        z
          .object({
            id: nodeId,
            name: z.string().trim().min(1).max(60),
            steps: z.array(nodeId).min(1).max(MAX_NODES),
          })
          .strict(),
      )
      .max(30)
      .optional(),
  })
  .strict();

export type WorkflowDefinition = z.infer<typeof definitionSchema>;
export type WorkflowNode = WorkflowDefinition['nodes'][number];
export type WorkflowTrigger = WorkflowDefinition['trigger'];

/** The ids a node can go to next. */
export function successors(node: WorkflowNode): (string | null)[] {
  switch (node.type) {
    case 'action':
      return node.onError === undefined ? [node.next] : [node.next, node.onError];
    case 'wait':
    case 'wait_until':
      return [node.next];
    case 'condition':
      return [node.yes, node.no];
    case 'wait_for_event':
      return [node.happened, node.timeout];
    case 'split':
      return node.branches.map((b) => b.next);
    case 'approval':
      return [node.approved, node.rejected];
    case 'branch':
      return [...node.cases.map((c) => c.next), node.otherwise];
  }
}

/**
 * Checks a workflow fully: shape, unique ids, every link points at a real step, every step
 * can be reached, no loops, every action exists with valid settings, and every filter is valid.
 * Returns the cleaned definition, or throws VALIDATION listing every problem found.
 */
export function validateDefinition(
  ctx: Ctx,
  input: unknown,
  registry: ActionRegistry,
): WorkflowDefinition {
  const def = parseInput(definitionSchema, input, 'workflow');
  const problems: string[] = [];
  const byId = new Map<string, WorkflowNode>();
  for (const node of def.nodes) {
    if (byId.has(node.id)) problems.push(`step id "${node.id}" is used twice`);
    byId.set(node.id, node);
  }
  const grouped = new Set<string>();
  for (const s of (def.groups ?? []).flatMap((g) => g.steps)) {
    if (!byId.has(s)) problems.push(`a group holds a step that no longer exists ("${s}")`);
    if (grouped.has(s)) problems.push(`step "${s}" is in two groups`);
    grouped.add(s);
  }
  if (!byId.has(def.entry)) problems.push(`the first step "${def.entry}" doesn't exist`);
  for (const node of def.nodes) {
    for (const next of successors(node)) {
      if (next !== null && !byId.has(next))
        problems.push(`step "${node.id}" leads to missing step "${next}"`);
    }
    if (node.type === 'action') {
      const action = registry.get(node.action);
      if (action === undefined) {
        problems.push(`step "${node.id}" uses unknown action "${node.action}"`);
      } else {
        const parsed = action.params.safeParse(node.params ?? {});
        if (!parsed.success) {
          problems.push(
            `step "${node.id}" (${node.action}): ${parsed.error.issues.map((i) => `${i.path.join('.') || 'params'} ${i.message}`).join('; ')}`,
          );
        } else {
          const problem = action.check?.(ctx, parsed.data) ?? null;
          if (problem !== null) problems.push(`step "${node.id}": ${problem}`);
        }
      }
    }
    if (node.type === 'wait_until' && node.field !== undefined)
      checkDateField(ctx, node.field, problems);
    if (node.type === 'condition') checkFilter(ctx, node.filter, `step "${node.id}"`, problems);
  }
  if (def.exitWhen !== undefined) checkFilter(ctx, def.exitWhen, 'the goal', problems);
  if (
    (def.trigger.type === 'schedule' || def.trigger.type === 'feed') &&
    ctx.db.prepare('SELECT 1 FROM segments WHERE id = ?').get(def.trigger.segmentId) === undefined
  ) {
    problems.push('the list it runs for no longer exists');
  }
  for (const name of missingShared(ctx, def)) {
    problems.push(`there is no shared value called “${name}”`);
  }
  if (def.trigger.type === 'date') {
    checkDateField(ctx, def.trigger.field, problems);
  }

  if (problems.length === 0) {
    // Depth-first search from the entry: finds loops and unreachable steps.
    const state = new Map<string, 'visiting' | 'done'>();
    const visit = (id: string, path: string[]): void => {
      if (state.get(id) === 'done') return;
      if (state.get(id) === 'visiting') {
        problems.push(`steps loop back on themselves: ${[...path, id].join(' → ')}`);
        return;
      }
      state.set(id, 'visiting');
      const node = byId.get(id);
      /* v8 ignore next -- every link was checked above */
      if (node === undefined) return;
      for (const next of successors(node)) {
        if (next !== null) visit(next, [...path, id]);
      }
      state.set(id, 'done');
    };
    visit(def.entry, []);
    for (const id of byId.keys()) {
      if (!state.has(id)) problems.push(`step "${id}" can never be reached`);
    }
  }
  if (problems.length > 0) {
    throw new SamError('VALIDATION', `Invalid workflow: ${problems.join('; ')}`, {
      details: { issues: problems.map((message) => ({ path: '', message })) },
    });
  }
  return def;
}

/** `field` is like "custom.renewal". */
function checkDateField(ctx: Ctx, field: string, problems: string[]): void {
  const key = field.slice(7);
  const found = listCustomFields(ctx, 'contact').find((f) => f.key === key);
  if (found?.type !== 'date') problems.push(`there is no date field called "${key}" on contacts`);
}

function checkFilter(ctx: Ctx, filter: unknown, where: string, problems: string[]): void {
  try {
    compileFilter(ctx, filter);
  } catch (error) {
    problems.push(`${where} has an invalid filter: ${(error as Error).message}`);
  }
}

/** Does an event type match a pattern like "email.*"? */
export function eventMatches(pattern: string, type: string): boolean {
  const p = pattern.split('.');
  const t = type.split('.');
  return p.length === t.length && p.every((part, i) => part === '*' || part === t[i]);
}

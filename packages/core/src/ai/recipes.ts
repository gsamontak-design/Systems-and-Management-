import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { usedActions } from '../workflows/forEach.js';
import { listSegments } from '../crm/segments.js';
import { given } from '../crm/validation.js';
import { BRANCH_OPS, describeCase } from '../workflows/branch.js';
import { validateDefinition, type WorkflowDefinition } from '../workflows/definition.js';
import {
  describeSchedule,
  SCHEDULE_EVERY,
  waitUntilSettings,
  type ScheduleTrigger,
} from '../workflows/schedule.js';

/**
 * A "recipe" is the simple, step-by-step way the AI (and people) describe an automation:
 * "when a form is sent, mark them a lead, wait 2 days, then make a call task". It becomes a
 * full workflow, which then opens on the canvas as a draft for the person to check.
 */
const duration = z
  .object({
    days: z.number().int().min(0).max(365).optional(),
    hours: z.number().int().min(0).max(1000).optional(),
    minutes: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();

const simpleStep = z.union([
  z
    .object({
      do: z.string().min(1).describe('An action name from the list'),
      with: z.record(z.string(), z.unknown()).optional().describe("The action's settings"),
    })
    .strict(),
  z.object({ wait: duration }).strict(),
  z
    .object({
      waitUntil: z
        .string()
        .regex(/^(\d{4}-\d{2}-\d{2}|custom\.\w+)$/)
        .describe('A day like "2027-01-31", or a date field like "custom.renewal"'),
      offsetDays: waitUntilSettings.offsetDays.describe('Days after it; negative is before'),
      at: waitUntilSettings.at.describe('Time of day, "HH:MM"'),
      ifPassed: waitUntilSettings.ifPassed.optional(),
    })
    .strict(),
  z
    .object({
      waitFor: z.string().min(1).describe('An event, e.g. "email.opened"'),
      upTo: duration,
      ifNot: z.enum(['continue', 'stop']).optional().describe('If it does not happen in time'),
    })
    .strict(),
]);
type SimpleStep = z.infer<typeof simpleStep>;

/** Go down one of several paths by a value, e.g. what an AI step sorted the message as. */
const chooseStep = z
  .object({
    choose: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe('The value to look at, e.g. "{{steps.s1.category}}"'),
    paths: z
      .array(
        z
          .object({
            when: z.enum(BRANCH_OPS).describe('How to compare'),
            is: z.string().max(200).optional().describe('What to compare with'),
            steps: z.array(simpleStep).max(10),
          })
          .strict(),
      )
      .min(1)
      .max(5),
    otherwise: z.array(simpleStep).max(10).optional(),
  })
  .strict();

const step = z.union([...simpleStep.options, chooseStep]);
type RecipeStep = z.infer<typeof step>;

export const recipeSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** An event type such as "form.submitted", "manual" to start people by hand, or "schedule". */
    startWhen: z.string().min(1),
    /** With startWhen "schedule": how often, and the list whose people each run starts. */
    schedule: z
      .object({
        every: z.enum(SCHEDULE_EVERY),
        at: z.string().optional().describe('Time of day, "HH:MM"'),
        weekday: z.number().int().min(0).max(6).optional().describe('0 is Sunday'),
        dayOfMonth: z.number().int().min(1).max(28).optional(),
        list: z.string().min(1).describe('The name of a saved list'),
      })
      .strict()
      .optional(),
    steps: z.array(step).min(1).max(30),
    /** Events that take a person out, e.g. ["email.replied"]. */
    stopWhen: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict();
export type Recipe = z.infer<typeof recipeSchema>;

const LAYOUT_GAP = 140;
const PATH_GAP = 260;

/** Names people (and the AI) often use for a setting, mapped to the real one. */
const SETTING_ALIASES: Record<string, Record<string, string>> = {
  update_contact: { stage: 'lifecycleStage', lifecycle: 'lifecycleStage' },
  create_task: { name: 'title', dueDays: 'dueInDays', days: 'dueInDays' },
  create_ticket: { title: 'subject', name: 'subject' },
  notify_team: { text: 'message', note: 'message' },
  start_automation: { workflow: 'automation', name: 'automation', sequence: 'automation' },
  stop_automations: { workflow: 'automation', name: 'automation', sequence: 'automation' },
  add_note: { note: 'text', message: 'text', body: 'text' },
  move_deal: { stageName: 'stage', to: 'stage' },
};

/** Steps always act on the person who started the automation, so a "contact" setting is dropped. */
function tidySettings(action: string, settings: Record<string, unknown>): Record<string, unknown> {
  const aliases = SETTING_ALIASES[action] ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (k === 'contact' || k === 'contactId') continue;
    const real = aliases[k] ?? k;
    if (!(real in out) || real === k) out[real] = v;
  }
  return out;
}

/** Things that happen in SAM that an automation can start on or wait for. */
export const KNOWN_EVENTS = [
  'contact.created',
  'contact.updated',
  'contact.lifecycle_changed',
  'contact.score_changed',
  'form.submitted',
  'email.sent',
  'email.opened',
  'email.clicked',
  'email.replied',
  'email.bounced',
  'sms.received',
  'whatsapp.received',
  'facebook.received',
  'facebook.commented',
  'instagram.received',
  'instagram.commented',
  'telegram.received',
  'lead.received',
  'chat.received',
  'deal.created',
  'deal.stage_changed',
  'deal.won',
  'deal.lost',
  'call.logged',
  'deal.stuck',
  'meeting.logged',
  'booking.created',
  'booking.cancelled',
  'event.invited',
  'event.signed_up',
  'event.waitlisted',
  'event.starting_soon',
  'event.attended',
  'event.missed',
  'event.cancelled',
  'event.left',
  'quote.sent',
  'quote.accepted',
  'quote.declined',
  'invoice.issued',
  'invoice.paid',
  'invoice.overdue',
  'invoice.reminded',
  'payment.received',
  'own_survey.sent',
  'own_survey.answered',
  'card.saved',
  'card.failed',
  'card.stopped',
  'subscription.created',
  'subscription.billed',
  'subscription.cancelled',
  'survey.answered',
  'ticket.created',
  'ticket.sla_breached',
  'portal.request',
  'portal.file',
  'form.file',
  'plan.step',
  'file.added',
] as const;

/** More of them: fewer people need these, so the small AI is not told about each. */
export const MORE_EVENTS = [
  'page.viewed',
  'company.signal',
  'email.first_opened',
  'email.first_clicked',
  'email.confirmed',
  'email.subscribed',
  'email.unsubscribed',
  'sms.sent',
  'sms.subscribed',
  'sms.unsubscribed',
  'chat.replied',
  'order.created',
  'quote.opened',
  'invoice.sent',
  'invoice.credited',
  'invoice.late_fee',
  'payment.refunded',
  'booking.rescheduled',
  'visit.planned',
  'visit.done',
  'visit.cancelled',
  'booking.reminded',
  'ticket.replied',
  'ticket.solved',
  'survey.sent',
  'review.requested',
  'asset.renewal_due',
  'deal.renewed',
  'deal.contact_added',
  'playbook.completed',
  'contact.archived',
  'contact.restored',
  'contact.merged',
  'discord.message',
  'live.message',
  'shop.order_placed',
  'shop.order_refunded',
  'shop.basket_left',
] as const;

/** Refuses events that never happen, so a typo can't make an automation that never runs. */
function checkEvent(ctx: Ctx, pattern: string, where: string, problems: string[]): void {
  if ([...KNOWN_EVENTS, ...MORE_EVENTS].some((e) => e === pattern)) return;
  if (pattern.endsWith('.*') && KNOWN_EVENTS.some((e) => e.startsWith(pattern.slice(0, -1))))
    return;
  if (ctx.db.prepare('SELECT 1 FROM events WHERE type = ? LIMIT 1').get(pattern) !== undefined)
    return;
  // custom.<kind>.created / .updated for the business's own kinds of record.
  const custom = /^custom\.([a-z][a-z0-9_]*)\.(created|updated|\*)$/.exec(pattern);
  if (
    custom !== null &&
    ctx.db.prepare('SELECT 1 FROM custom_objects WHERE key = ?').get(custom[1]) !== undefined
  )
    return;
  problems.push(`${where} "${pattern}" is not something that happens in SAM`);
}

/** Every step in the order written, paths included: step n gets the id "sn". */
function flatSteps(steps: readonly RecipeStep[]): RecipeStep[] {
  return steps.flatMap((s) =>
    'choose' in s ? [s, ...s.paths.flatMap((p) => p.steps), ...(s.otherwise ?? [])] : [s],
  );
}

function scheduleFor(ctx: Ctx, recipe: Recipe, problems: string[]): ScheduleTrigger | null {
  const s = recipe.schedule;
  if (s === undefined) {
    problems.push('startWhen "schedule" needs a schedule with the list to run for');
    return null;
  }
  const lists = listSegments(ctx);
  const list = lists.find((l) => l.name.toLowerCase() === s.list.trim().toLowerCase());
  if (list === undefined) {
    problems.push(
      `there is no list called "${s.list}" (lists: ${lists.map((l) => l.name).join(', ') || 'none yet'})`,
    );
    return null;
  }
  return {
    type: 'schedule',
    every: s.every,
    ...(s.at === undefined ? {} : { at: s.at }),
    ...(s.weekday === undefined ? {} : { weekday: s.weekday }),
    ...(s.dayOfMonth === undefined ? {} : { dayOfMonth: s.dayOfMonth }),
    segmentId: list.id,
  };
}

/** Turns a recipe into a checked workflow definition (throws VALIDATION with every problem). */
export function recipeToWorkflow(
  ctx: Ctx,
  recipe: Recipe,
  registry: ActionRegistry,
): WorkflowDefinition {
  const problems: string[] = [];
  const special = recipe.startWhen === 'manual' || recipe.startWhen === 'schedule';
  if (!special) checkEvent(ctx, recipe.startWhen, 'startWhen', problems);
  const all = flatSteps(recipe.steps);
  for (const s of all) if ('waitFor' in s) checkEvent(ctx, s.waitFor, 'waitFor', problems);
  for (const e of recipe.stopWhen ?? []) checkEvent(ctx, e, 'stopWhen', problems);
  const schedule = recipe.startWhen === 'schedule' ? scheduleFor(ctx, recipe, problems) : null;
  if (problems.length > 0) {
    const eventProblem = problems.some((p) => p.includes('is not something that happens'));
    throw new SamError(
      'VALIDATION',
      `${problems.join('; ')}.${eventProblem ? ` Events you can use: ${KNOWN_EVENTS.join(', ')}` : ''}`,
    );
  }
  const ids = new Map(all.map((s, i) => [s, `s${String(i + 1)}`]));
  const idOf = (s: RecipeStep) => ids.get(s) ?? '';
  const nodes: Record<string, unknown>[] = [];
  let row = 1; // The start box is in row 0.
  /** Adds a run of steps that ends by going to `after`; returns where the run starts. */
  const chain = (steps: readonly RecipeStep[], after: string | null, x: number): string | null => {
    steps.forEach((s, i) => {
      const following = steps[i + 1];
      const next = following === undefined ? after : idOf(following);
      const ui = { x, y: row * LAYOUT_GAP };
      row += 1;
      if ('choose' in s) {
        const startRow = row;
        let deepest = row;
        const paths = [...s.paths.map((p) => p.steps), s.otherwise ?? []].map((pathSteps, n) => {
          row = startRow;
          const entry = chain(pathSteps, next, x + n * PATH_GAP);
          deepest = Math.max(deepest, row);
          return entry;
        });
        row = deepest;
        nodes.push({
          id: idOf(s),
          type: 'branch',
          value: s.choose,
          cases: s.paths.map((p, n) => ({
            op: p.when,
            ...(p.is === undefined ? {} : { compare: p.is }),
            next: paths[n] ?? null,
          })),
          otherwise: paths.at(-1) ?? null,
          ui,
        });
        return;
      }
      nodes.push(simpleNode(s, idOf(s), next, ui));
    });
    return steps[0] === undefined ? after : idOf(steps[0]);
  };
  chain(recipe.steps, null, 0);
  nodes.sort((a, b) => Number(String(a.id).slice(1)) - Number(String(b.id).slice(1)));
  return validateDefinition(
    ctx,
    {
      trigger:
        schedule ??
        (recipe.startWhen === 'manual'
          ? { type: 'manual' }
          : { type: 'event', eventType: recipe.startWhen }),
      entry: 's1',
      nodes,
      ...(recipe.stopWhen === undefined || recipe.stopWhen.length === 0
        ? {}
        : { exitOn: recipe.stopWhen }),
    },
    registry,
  );
}

/**
 * The small model sometimes writes a wait as an action ({"do": "wait", "with": {"days": 3}});
 * that is read as the wait it means.
 */
function waitAsAction(s: SimpleStep): z.infer<typeof duration> | null {
  if (!('do' in s) || !['wait', 'delay', 'pause'].includes(s.do.toLowerCase())) return null;
  const parsed = duration.safeParse(s.with ?? {});
  return parsed.success && Object.values(parsed.data).some((v) => v !== undefined && v > 0)
    ? parsed.data
    : null;
}

function simpleNode(
  s: SimpleStep,
  id: string,
  next: string | null,
  ui: { x: number; y: number },
): Record<string, unknown> {
  const waited = waitAsAction(s);
  if (waited !== null) return { id, type: 'wait', duration: waited, next, ui };
  if ('do' in s) {
    return {
      id,
      type: 'action',
      action: s.do,
      ...(s.with === undefined ? {} : { params: tidySettings(s.do, s.with) }),
      next,
      ui,
    };
  }
  if ('wait' in s) return { id, type: 'wait', duration: s.wait, next, ui };
  if ('waitUntil' in s) {
    const { waitUntil, ifPassed, ...when } = s;
    return {
      id,
      type: 'wait_until',
      [waitUntil.startsWith('custom.') ? 'field' : 'date']: waitUntil,
      ...given(when),
      ifPassed: ifPassed ?? 'continue',
      next,
      ui,
    };
  }
  return {
    id,
    type: 'wait_for_event',
    eventType: s.waitFor,
    within: s.upTo,
    happened: next,
    timeout: s.ifNot === 'stop' ? null : next,
    ui,
  };
}

/** What still has to be connected or turned on for these steps to work. */
export function recipeNeeds(ctx: Ctx, recipe: Recipe, registry: ActionRegistry): string[] {
  return registry.needsFor(
    ctx,
    flatSteps(recipe.steps).flatMap((s) => ('do' in s ? usedActions(s.do, s.with) : [])),
  );
}

const plural = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
const durationWords = (d: z.infer<typeof duration>) =>
  [
    d.days === undefined || d.days === 0 ? null : plural(d.days, 'day'),
    d.hours === undefined || d.hours === 0 ? null : plural(d.hours, 'hour'),
    d.minutes === undefined || d.minutes === 0 ? null : plural(d.minutes, 'minute'),
  ]
    .filter((x) => x !== null)
    .join(' ');

/** "form.submitted" as people read it. */
const eventWords = (type: string) => type.replace(/[._]/g, ' ');

/** "When form submitted: Update contact, then wait 2 days, then Create a task" */
export function describeRecipe(recipe: Recipe, registry: ActionRegistry): string {
  const one = (s: RecipeStep): string => {
    if ('do' in s) {
      const waited = waitAsAction(s);
      return waited === null
        ? (registry.get(s.do)?.label ?? s.do)
        : `wait ${durationWords(waited)}`;
    }
    if ('wait' in s) return `wait ${durationWords(s.wait)}`;
    if ('waitUntil' in s) {
      const n = s.offsetDays ?? 0;
      const day = s.waitUntil.startsWith('custom.')
        ? `their ${s.waitUntil.slice(7).replaceAll('_', ' ')}`
        : s.waitUntil;
      return `wait until ${n === 0 ? '' : `${plural(Math.abs(n), 'day')} ${n < 0 ? 'before' : 'after'} `}${day}`;
    }
    if ('waitFor' in s)
      return `wait up to ${durationWords(s.upTo)} for ${eventWords(s.waitFor)}${s.ifNot === 'stop' ? ' (or stop)' : ''}`;
    const path = (steps: readonly RecipeStep[]) =>
      steps.length === 0 ? 'nothing' : steps.map(one).join(', then ');
    const paths = s.paths.map(
      (p) => `if it ${describeCase({ op: p.when, compare: p.is })}: ${path(p.steps)}`,
    );
    if (s.otherwise !== undefined && s.otherwise.length > 0)
      paths.push(`otherwise: ${path(s.otherwise)}`);
    return `choose by ${s.choose} (${paths.join('; ')})`;
  };
  const start =
    recipe.startWhen === 'manual'
      ? 'Started by hand'
      : recipe.startWhen === 'schedule' && recipe.schedule !== undefined
        ? `${describeSchedule({ type: 'schedule', segmentId: '', ...recipe.schedule })}, for the list ${recipe.schedule.list}`
        : `When ${eventWords(recipe.startWhen)}`;
  const stop =
    recipe.stopWhen === undefined || recipe.stopWhen.length === 0
      ? ''
      : `; stops on ${recipe.stopWhen.map(eventWords).join(', ')}`;
  return `${start}: ${recipe.steps.map(one).join(', then ')}${stop}`;
}

/** The actions a recipe may use, with their settings, in words the AI reads. */
export function actionGuide(registry: ActionRegistry): string {
  return registry
    .list()
    .map((a) => {
      const schema = z.toJSONSchema(a.params, { io: 'input', unrepresentable: 'any' }) as {
        properties?: Record<string, { type?: unknown; enum?: unknown[] }>;
        required?: string[];
      };
      const fields = Object.entries(schema.properties ?? {}).map(([k, v]) => {
        const kind = Array.isArray(v.enum)
          ? v.enum.join('|')
          : typeof v.type === 'string'
            ? v.type
            : 'any';
        return `${k}${schema.required?.includes(k) === true ? '' : '?'}: ${kind}`;
      });
      return `- ${a.name} (${a.description}) settings: {${fields.join(', ')}}`;
    })
    .join('\n');
}

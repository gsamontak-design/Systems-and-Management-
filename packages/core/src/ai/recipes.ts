import { z } from 'zod';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { validateDefinition, type WorkflowDefinition } from '../workflows/definition.js';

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

const step = z.union([
  z
    .object({
      do: z.string().min(1).describe('An action name from the list'),
      with: z.record(z.string(), z.unknown()).optional().describe("The action's settings"),
    })
    .strict(),
  z.object({ wait: duration }).strict(),
  z
    .object({
      waitFor: z.string().min(1).describe('An event, e.g. "email.opened"'),
      upTo: duration,
      ifNot: z.enum(['continue', 'stop']).optional().describe('If it does not happen in time'),
    })
    .strict(),
]);

export const recipeSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    /** An event type such as "form.submitted", or "manual" to start people by hand. */
    startWhen: z.string().min(1),
    steps: z.array(step).min(1).max(30),
    /** Events that take a person out, e.g. ["email.replied"]. */
    stopWhen: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict();
export type Recipe = z.infer<typeof recipeSchema>;

const LAYOUT_GAP = 140;

/** Names people (and the AI) often use for a setting, mapped to the real one. */
const SETTING_ALIASES: Record<string, Record<string, string>> = {
  update_contact: { stage: 'lifecycleStage', lifecycle: 'lifecycleStage' },
  create_task: { name: 'title', dueDays: 'dueInDays', days: 'dueInDays' },
  create_ticket: { title: 'subject', name: 'subject' },
  notify_team: { text: 'message', note: 'message' },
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
  'chat.received',
  'deal.created',
  'deal.stage_changed',
  'booking.created',
  'booking.cancelled',
  'quote.sent',
  'quote.accepted',
  'quote.declined',
  'invoice.issued',
  'invoice.paid',
  'invoice.overdue',
  'invoice.reminded',
  'payment.received',
  'subscription.created',
  'subscription.billed',
  'subscription.cancelled',
  'survey.answered',
  'ticket.created',
  'ticket.sla_breached',
  'portal.request',
] as const;

/** Refuses events that never happen, so a typo can't make an automation that never runs. */
function checkEvent(ctx: Ctx, pattern: string, where: string, problems: string[]): void {
  if ((KNOWN_EVENTS as readonly string[]).includes(pattern)) return;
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

/** Turns a recipe into a checked workflow definition (throws VALIDATION with every problem). */
export function recipeToWorkflow(
  ctx: Ctx,
  recipe: Recipe,
  registry: ActionRegistry,
): WorkflowDefinition {
  const problems: string[] = [];
  if (recipe.startWhen !== 'manual') checkEvent(ctx, recipe.startWhen, 'startWhen', problems);
  for (const s of recipe.steps) if ('waitFor' in s) checkEvent(ctx, s.waitFor, 'waitFor', problems);
  for (const e of recipe.stopWhen ?? []) checkEvent(ctx, e, 'stopWhen', problems);
  if (problems.length > 0) {
    throw new SamError(
      'VALIDATION',
      `${problems.join('; ')}. Events you can use: ${KNOWN_EVENTS.join(', ')}`,
    );
  }
  const id = (i: number) => `s${String(i + 1)}`;
  const nodes = recipe.steps.map((s, i) => {
    const next = i + 1 < recipe.steps.length ? id(i + 1) : null;
    const ui = { x: 0, y: i * LAYOUT_GAP };
    if ('do' in s) {
      return {
        id: id(i),
        type: 'action',
        action: s.do,
        ...(s.with === undefined ? {} : { params: tidySettings(s.do, s.with) }),
        next,
        ui,
      };
    }
    if ('wait' in s) return { id: id(i), type: 'wait', duration: s.wait, next, ui };
    return {
      id: id(i),
      type: 'wait_for_event',
      eventType: s.waitFor,
      within: s.upTo,
      happened: next,
      timeout: s.ifNot === 'stop' ? null : next,
      ui,
    };
  });
  return validateDefinition(
    ctx,
    {
      trigger:
        recipe.startWhen === 'manual'
          ? { type: 'manual' }
          : { type: 'event', eventType: recipe.startWhen },
      entry: 's1',
      nodes,
      ...(recipe.stopWhen === undefined || recipe.stopWhen.length === 0
        ? {}
        : { exitOn: recipe.stopWhen }),
    },
    registry,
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

/** "When form.submitted: Update contact, then wait 2 days, then Create a task" */
export function describeRecipe(recipe: Recipe, registry: ActionRegistry): string {
  const steps = recipe.steps.map((s) => {
    if ('do' in s) return registry.get(s.do)?.label ?? s.do;
    if ('wait' in s) return `wait ${durationWords(s.wait)}`;
    return `wait up to ${durationWords(s.upTo)} for ${s.waitFor}${s.ifNot === 'stop' ? ' (or stop)' : ''}`;
  });
  const start = recipe.startWhen === 'manual' ? 'Started by hand' : `When ${recipe.startWhen}`;
  const stop =
    recipe.stopWhen === undefined || recipe.stopWhen.length === 0
      ? ''
      : `; stops on ${recipe.stopWhen.join(', ')}`;
  return `${start}: ${steps.join(', then ')}${stop}`;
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

import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { fillFields } from '../channels/templates.js';
import { SamError } from '../errors.js';
import type { SamEvent } from '../events/events.js';
import type { ActionRegistry } from './actions.js';
import { eventMatches } from './definition.js';
import { runForEvent } from './engine.js';
import { usedActions } from './forEach.js';
import { runningWorkflows } from './store.js';
import { stepValues } from './values.js';

/**
 * "Reply to a webhook": an automation started by an incoming webhook chooses what the caller
 * is sent back. The caller waits a few seconds at most; without a reply by then it gets
 * SAM's usual one. For webhooks posted straight to this computer and, when the owner switched
 * that on, those that come through the online relay (relay/hookReplies.ts).
 */
const NAME = 'reply_to_webhook';
export const WEBHOOK_REPLY_MS = 5000;

export interface WebhookReply {
  status: number;
  type: 'json' | 'text';
  body: string;
}

/** Callers waiting right now, by the event their post became. */
const waiting = new Map<string, (reply: WebhookReply) => void>();

const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const params = z
  .object({
    status: z
      .number()
      .int()
      .min(200)
      .max(599)
      .refine((s) => s < 300 || s >= 400, 'can’t send the caller to another address')
      .refine((s) => s !== 204 && s !== 205, 'use 200; this one can’t have a text')
      .optional(),
    type: z.enum(['json', 'text']).optional(),
    body: z.string().trim().min(1).max(10_000),
  })
  .strict()
  // Every tag stands for a 0 here, which is fine both inside quotes and as a bare number.
  .refine((p) => p.type === 'text' || isJson(p.body.replace(/\{\{[^{}]*\}\}/g, '0')), {
    error:
      'is not valid JSON; put quotes around tags that hold text, like {"name": "{{firstName}}"}',
    path: ['body'],
  });

export function registerWebhookReply(registry: ActionRegistry): ActionRegistry {
  return registry.register({
    name: NAME,
    label: 'Reply to a webhook',
    description:
      'Choose what the app that posted the webhook gets back: a status (200 unless you change it) and JSON such as {"ok": true, "id": "{{steps.<id>.ticketId}}"}, or plain text. The reply has to be ready within 5 seconds; otherwise the app gets SAM\'s usual reply. For webhooks that arrive through the website relay, first switch it on under Settings, Webhooks; while this computer is off or asleep they get the usual reply.',
    params,
    run: (ac, p) => {
      const type = p.type ?? 'json';
      const values = stepValues(ac);
      const body = fillFields(
        p.body,
        type === 'text'
          ? values
          : Object.fromEntries(
              Object.entries(values).map(([k, v]) => [k, JSON.stringify(v).slice(1, -1)]),
            ),
      );
      if (type === 'json' && !isJson(body)) {
        throw new SamError('VALIDATION', 'With the tags filled in, the reply is not valid JSON');
      }
      const reply: WebhookReply = { status: p.status ?? 200, type, body };
      const event = ac.ctx.db
        .prepare('SELECT trigger_event_id FROM enrollments WHERE id = ?')
        .pluck()
        .get(ac.enrollmentId) as string | null | undefined;
      const answer = event == null ? undefined : waiting.get(event);
      answer?.(reply);
      return { ...reply, sent: answer === undefined ? 'no' : 'yes' };
    },
  });
}

/** Whether a running automation replies to webhooks (that become this type of event). */
export function anyWebhookReply(ctx: Ctx, eventType?: string): boolean {
  return runningWorkflows(ctx).some(
    ({ definition: d }) =>
      d.trigger.type === 'event' &&
      (eventType === undefined || eventMatches(d.trigger.eventType, eventType)) &&
      d.nodes.some((n) => n.type === 'action' && usedActions(n.action, n.params).includes(NAME)),
  );
}

/**
 * The reply an automation gives to the webhook that became `event`, or null for the usual
 * one: no automation replies, it wasn't ready in time, or it stopped before replying. The
 * automation itself carries on either way.
 */
export async function webhookReply(
  ctx: Ctx,
  registry: ActionRegistry,
  event: SamEvent,
  limitMs = WEBHOOK_REPLY_MS,
): Promise<WebhookReply | null> {
  // The same post sent again gets the same answer.
  const given = ctx.db
    .prepare(
      `SELECT s.detail FROM enrollment_steps s JOIN enrollments e ON e.id = s.enrollment_id
       WHERE e.trigger_event_id = ? AND s.outcome = 'done'
         AND json_extract(s.detail, '$.action') = ? ORDER BY s.id LIMIT 1`,
    )
    .pluck()
    .get(event.id, NAME) as string | undefined;
  if (given !== undefined) return JSON.parse(given) as WebhookReply;
  if (!anyWebhookReply(ctx, event.type)) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<WebhookReply | null>((resolve) => {
      waiting.set(event.id, resolve);
      const usual = () => {
        resolve(null);
      };
      timer = setTimeout(usual, limitMs);
      // The post is safely written down, so if this breaks the background work tries it again.
      runForEvent(ctx, registry, event.id).then(usual, usual);
    });
  } finally {
    clearTimeout(timer);
    waiting.delete(event.id);
  }
}

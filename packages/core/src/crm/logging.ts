import { z } from 'zod';
import { SamError } from '../errors.js';
import { recordEvent, type SamEvent } from '../events/events.js';
import { getContact } from './contacts.js';
import type { Ctx } from './context.js';
import { applyCustomValues } from './customFields.js';
import { parseInput } from './validation.js';

/**
 * Logging calls and meetings (like HubSpot's "Log call" and Salesforce's "Log a call"):
 * what happened when someone on the team talked to a contact outside SAM, with the outcome,
 * so it shows on the timeline and in the sales activity counts.
 */
export const LOG_KINDS = ['call', 'meeting'] as const;
export const CALL_OUTCOMES = [
  'connected',
  'left voicemail',
  'no answer',
  'busy',
  'wrong number',
] as const;
export const MEETING_OUTCOMES = ['completed', 'no show', 'rescheduled', 'cancelled'] as const;

const logSchema = z
  .object({
    contactId: z.string().min(1),
    kind: z.enum(LOG_KINDS),
    outcome: z.string().trim().min(1).max(40),
    notes: z.string().trim().max(5000).optional(),
    minutes: z
      .number()
      .int()
      .min(0)
      .max(24 * 60)
      .optional(),
    /** When it happened; now if left out. Not in the future. */
    at: z.iso.datetime({ offset: true }).optional(),
    /** Own fields. Left out, even required ones may stay empty. */
    custom: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    const allowed: readonly string[] = v.kind === 'call' ? CALL_OUTCOMES : MEETING_OUTCOMES;
    if (!allowed.includes(v.outcome)) {
      c.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: `a ${v.kind} outcome is one of: ${allowed.join(', ')}`,
      });
    }
  });
export type LogInput = z.input<typeof logSchema>;

export function logActivity(ctx: Ctx, input: LogInput): SamEvent {
  const v = parseInput(logSchema, input, 'logged activity');
  getContact(ctx, v.contactId);
  if (v.at !== undefined && new Date(v.at).getTime() > ctx.now().getTime() + 60_000) {
    throw new SamError('VALIDATION', 'Log a call or meeting after it happens');
  }
  return recordEvent(ctx, {
    type: `${v.kind}.logged`,
    contactId: v.contactId,
    source: 'user',
    ...(v.at === undefined ? {} : { occurredAt: v.at }),
    properties: {
      outcome: v.outcome,
      ...(v.notes === undefined || v.notes === '' ? {} : { notes: v.notes }),
      ...(v.minutes === undefined ? {} : { minutes: v.minutes }),
      by: ctx.actor?.name ?? null,
      byId: ctx.actor?.id ?? null,
      ...(v.custom === undefined
        ? {}
        : { custom: applyCustomValues(ctx, 'activity', {}, v.custom) }),
    },
  });
}

/** Calls and meetings logged per person on the team over the last few days. */
export function activityCounts(
  ctx: Ctx,
  days: number,
): { by: string; calls: number; connected: number; meetings: number }[] {
  const d = Math.min(Math.max(Math.round(days), 1), 366);
  const to = new Date(ctx.now().getTime() + 60_000).toISOString();
  const from = new Date(ctx.now().getTime() - d * 86_400_000).toISOString();
  return ctx.db
    .prepare(
      `SELECT coalesce(json_extract(properties, '$.by'), 'Someone') AS by,
              sum(type = 'call.logged') AS calls,
              sum(type = 'call.logged' AND json_extract(properties, '$.outcome') = 'connected') AS connected,
              sum(type = 'meeting.logged') AS meetings
       FROM events WHERE type IN ('call.logged', 'meeting.logged') AND occurred_at >= ? AND occurred_at < ?
       GROUP BY 1 ORDER BY calls + meetings DESC, 1`,
    )
    .all(from, to) as { by: string; calls: number; connected: number; meetings: number }[];
}

/** What the public API's description is made from. */
export const activitySchemas = { create: logSchema };

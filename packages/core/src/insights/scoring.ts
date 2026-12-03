import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { compileFilter } from '../crm/filters.js';
import { notFound, parseInput } from '../crm/validation.js';
import { EVENT_TYPE_PATTERN, recordEvent } from '../events/events.js';

/**
 * Lead scoring: each contact gets points for what they do (events such as a form sign-up or
 * an email click, optionally only recent ones) and for who they are (a contact filter, such
 * as "works at a company in weddings"). Scores are worked out from the records, so they are
 * always explainable: every score comes with the rules that made it.
 */
export type ScoreRuleKind = 'event' | 'fit';

export interface ScoreRule {
  id: string;
  name: string;
  kind: ScoreRuleKind;
  /** For event rules: which event counts. */
  eventType: string | null;
  /** For event rules: event properties that must match exactly, e.g. {"utm.source": "instagram"}. */
  match: Record<string, string | number | boolean>;
  /** For fit rules: a contact filter, as used by segments. */
  filter: unknown;
  points: number;
  /** Only count events from the last N days (so interest fades). */
  withinDays: number | null;
  /** How many matching events count at most. */
  maxTimes: number;
  createdAt: string;
}

export interface ScoreLine {
  rule: string;
  points: number;
}

export interface ContactScore {
  contactId: string;
  score: number;
  breakdown: ScoreLine[];
  computedAt: string;
}

const PROPERTY_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}(\.[A-Za-z_][A-Za-z0-9_]{0,40}){0,2}$/;

const ruleSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    eventType: z.string().regex(EVENT_TYPE_PATTERN, 'not an event name').optional(),
    match: z
      .record(
        z.string().regex(PROPERTY_KEY, 'not a property name'),
        z.union([z.string().max(200), z.number(), z.boolean()]),
      )
      .optional(),
    filter: z.unknown().optional(),
    points: z
      .number()
      .int()
      .min(-100)
      .max(100)
      .refine((n) => n !== 0, 'points cannot be 0'),
    withinDays: z.number().int().min(1).max(3650).nullable().optional(),
    maxTimes: z.number().int().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    const hasEvent = v.eventType !== undefined;
    const hasFilter = v.filter !== undefined;
    if (hasEvent === hasFilter) {
      c.addIssue({
        code: 'custom',
        path: ['eventType'],
        message: 'give either an event (for what they do) or a filter (for who they are)',
      });
    }
    if (hasFilter && (v.match !== undefined || v.withinDays != null || v.maxTimes !== undefined)) {
      c.addIssue({
        code: 'custom',
        path: ['filter'],
        message: 'match, withinDays and maxTimes only go with an event',
      });
    }
  });

export type ScoreRuleInput = z.input<typeof ruleSchema>;

interface RuleRow {
  id: string;
  name: string;
  kind: ScoreRuleKind;
  event_type: string | null;
  match: string;
  filter: string | null;
  points: number;
  within_days: number | null;
  max_times: number;
  created_at: string;
}

function fromRow(r: RuleRow): ScoreRule {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    eventType: r.event_type,
    match: JSON.parse(r.match) as ScoreRule['match'],
    filter: r.filter === null ? null : (JSON.parse(r.filter) as unknown),
    points: r.points,
    withinDays: r.within_days,
    maxTimes: r.max_times,
    createdAt: r.created_at,
  };
}

export function createScoreRule(ctx: Ctx, input: ScoreRuleInput): ScoreRule {
  const v = parseInput(ruleSchema, input, 'score rule');
  // Checks the filter now, so a broken rule can never break scoring later.
  if (v.filter !== undefined) compileFilter(ctx, v.filter);
  const row: RuleRow = {
    id: ctx.newId(),
    name: v.name,
    kind: v.eventType === undefined ? 'fit' : 'event',
    event_type: v.eventType ?? null,
    match: JSON.stringify(v.match ?? {}),
    filter: v.filter === undefined ? null : JSON.stringify(v.filter),
    points: v.points,
    within_days: v.withinDays ?? null,
    max_times: v.maxTimes ?? 1,
    created_at: timestamp(ctx),
  };
  ctx.db
    .prepare(
      `INSERT INTO score_rules (id, name, kind, event_type, match, filter, points, within_days,
         max_times, created_at)
       VALUES (@id, @name, @kind, @event_type, @match, @filter, @points, @within_days,
         @max_times, @created_at)`,
    )
    .run(row);
  return fromRow(row);
}

export function listScoreRules(ctx: Ctx): ScoreRule[] {
  return (
    ctx.db.prepare('SELECT * FROM score_rules ORDER BY created_at, id').all() as RuleRow[]
  ).map(fromRow);
}

export function deleteScoreRule(ctx: Ctx, id: string): void {
  const r = ctx.db.prepare('DELETE FROM score_rules WHERE id = ?').run(id);
  if (r.changes === 0) throw notFound('Score rule', id);
}

/** A sensible first set of rules for a small business, added only when there are none. */
export function addStarterScoreRules(ctx: Ctx): ScoreRule[] {
  if (listScoreRules(ctx).length > 0) {
    throw new SamError('CONFLICT', 'There are already scoring rules; starter rules not added');
  }
  const starters: ScoreRuleInput[] = [
    { name: 'Filled in a form', eventType: 'form.submitted', points: 20, maxTimes: 2 },
    {
      name: 'Clicked an email',
      eventType: 'email.clicked',
      points: 5,
      maxTimes: 4,
      withinDays: 30,
    },
    { name: 'Opened an email', eventType: 'email.opened', points: 1, maxTimes: 5, withinDays: 30 },
    { name: 'Replied to an email', eventType: 'email.replied', points: 10, withinDays: 60 },
    { name: 'Booked a meeting', eventType: 'booking.created', points: 25, withinDays: 90 },
    { name: 'Chatted on the website', eventType: 'chat.received', points: 10, withinDays: 30 },
    { name: 'Email bounced', eventType: 'email.bounced', points: -20 },
    {
      name: 'Has a phone number',
      filter: { field: 'phone', op: 'is_not_empty' },
      points: 5,
    },
  ];
  return ctx.db.transaction(() => starters.map((s) => createScoreRule(ctx, s)))();
}

function propertySql(key: string): string {
  // Keys are checked against PROPERTY_KEY, so they are safe inside a JSON path.
  return `json_extract(properties, '$.${key}')`;
}

/** Works out one contact's score from the rules, without saving it. */
export function computeScore(
  ctx: Ctx,
  contactId: string,
  rules = listScoreRules(ctx),
): ContactScore {
  if (ctx.db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(contactId) === undefined) {
    throw notFound('Contact', contactId);
  }
  const now = ctx.now();
  const breakdown: ScoreLine[] = [];
  for (const rule of rules) {
    let times = 0;
    if (rule.kind === 'event') {
      const where = ['contact_id = ?', 'type = ?'];
      const params: unknown[] = [contactId, rule.eventType];
      if (rule.withinDays !== null) {
        where.push('occurred_at >= ?');
        params.push(new Date(now.getTime() - rule.withinDays * 86_400_000).toISOString());
      }
      for (const [key, value] of Object.entries(rule.match)) {
        where.push(`${propertySql(key)} = ?`);
        params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
      }
      const row = ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where.join(' AND ')}`)
        .get(...params) as { n: number };
      times = Math.min(row.n, rule.maxTimes);
    } else {
      const { sql, params } = compileFilter(ctx, rule.filter);
      times =
        ctx.db
          .prepare(`SELECT 1 FROM contacts c WHERE c.id = ? AND ${sql}`)
          .get(contactId, ...params) === undefined
          ? 0
          : 1;
    }
    if (times > 0) breakdown.push({ rule: rule.name, points: times * rule.points });
  }
  const total = breakdown.reduce((sum, l) => sum + l.points, 0);
  return {
    contactId,
    score: Math.max(0, total),
    breakdown,
    computedAt: now.toISOString(),
  };
}

/**
 * Re-scores contacts (all active ones, or the ones given) and saves the scores. A change is
 * recorded as a contact.score_changed event, so an automation can start when someone gets hot.
 */
export function recomputeScores(
  ctx: Ctx,
  options: { contactIds?: string[] } = {},
): { scored: number; changed: number } {
  const rules = listScoreRules(ctx);
  const ids =
    options.contactIds ??
    (
      ctx.db.prepare('SELECT id FROM contacts WHERE archived_at IS NULL ORDER BY id').all() as {
        id: string;
      }[]
    ).map((r) => r.id);
  let changed = 0;
  const save = ctx.db.prepare(
    `INSERT INTO contact_scores (contact_id, score, breakdown, computed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (contact_id) DO UPDATE SET score = excluded.score, breakdown = excluded.breakdown,
       computed_at = excluded.computed_at`,
  );
  ctx.db.transaction(() => {
    for (const id of ids) {
      const s = computeScore(ctx, id, rules);
      const before = ctx.db
        .prepare('SELECT score FROM contact_scores WHERE contact_id = ?')
        .get(id) as { score: number } | undefined;
      save.run(id, s.score, JSON.stringify(s.breakdown), s.computedAt);
      if ((before?.score ?? 0) !== s.score) {
        changed++;
        recordEvent(ctx, {
          type: 'contact.score_changed',
          contactId: id,
          source: 'system',
          properties: { from: before?.score ?? 0, to: s.score },
        });
      }
    }
  })();
  return { scored: ids.length, changed };
}

interface ScoreRow {
  contact_id: string;
  score: number;
  breakdown: string;
  computed_at: string;
}

/** The saved score, or 0 with no breakdown if the contact has not been scored yet. */
export function getScore(ctx: Ctx, contactId: string): ContactScore {
  const row = ctx.db.prepare('SELECT * FROM contact_scores WHERE contact_id = ?').get(contactId) as
    ScoreRow | undefined;
  if (row === undefined) {
    if (ctx.db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(contactId) === undefined) {
      throw notFound('Contact', contactId);
    }
    return { contactId, score: 0, breakdown: [], computedAt: '' };
  }
  return {
    contactId: row.contact_id,
    score: row.score,
    breakdown: JSON.parse(row.breakdown) as ScoreLine[],
    computedAt: row.computed_at,
  };
}

export interface HotLead {
  contactId: string;
  name: string;
  email: string | null;
  lifecycleStage: string;
  score: number;
  breakdown: ScoreLine[];
}

/** The highest-scoring active contacts who are not customers yet. */
export function hottestLeads(
  ctx: Ctx,
  options: { limit?: number; minScore?: number } = {},
): HotLead[] {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
  const rows = ctx.db
    .prepare(
      `SELECT c.id, c.first_name, c.last_name, c.email, c.lifecycle_stage, s.score, s.breakdown
       FROM contact_scores s JOIN contacts c ON c.id = s.contact_id
       WHERE c.archived_at IS NULL AND s.score >= ?
         AND c.lifecycle_stage NOT IN ('customer', 'evangelist', 'other')
       ORDER BY s.score DESC, c.id LIMIT ?`,
    )
    .all(Math.max(options.minScore ?? 1, 0), limit) as {
    id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    lifecycle_stage: string;
    score: number;
    breakdown: string;
  }[];
  return rows.map((r) => ({
    contactId: r.id,
    name: [r.first_name, r.last_name].filter((x) => x !== null).join(' ') || (r.email ?? r.id),
    email: r.email,
    lifecycleStage: r.lifecycle_stage,
    score: r.score,
    breakdown: JSON.parse(r.breakdown) as ScoreLine[],
  }));
}

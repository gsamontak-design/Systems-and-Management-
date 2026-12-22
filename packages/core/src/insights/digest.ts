import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { seenByNow } from '../team/access.js';
import { listUsers } from '../team/users.js';
import { nextRun } from '../workflows/schedule.js';
import { overview } from './reports.js';

/**
 * A weekly summary email for the team (like HubSpot's scheduled dashboard emails and
 * Salesforce's report subscriptions): last week's numbers, plus what needs doing. It goes
 * only to people on the team, from the business's own mailbox, on the day and hour chosen.
 */
const KEY = 'weekly_digest';

const digestSchema = z
  .object({
    on: z.boolean(),
    /** 0 is Sunday … 6 is Saturday. */
    weekday: z.number().int().min(0).max(6),
    /** "HH:MM" in the business's time zone. */
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 08:00'),
    /** Team members who get it. */
    userIds: z.array(z.string().min(1)).max(50),
  })
  .strict();
export type DigestSettings = z.infer<typeof digestSchema>;

interface Stored extends DigestSettings {
  /** When it last went out (or was switched on), so each week sends once. */
  since: string;
}

const DEFAULTS: DigestSettings = { on: false, weekday: 1, at: '08:00', userIds: [] };

function stored(ctx: Ctx): Stored | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? null : (JSON.parse(row.value) as Stored);
}

function store(ctx: Ctx, value: Stored): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(value));
}

export function getDigestSettings(ctx: Ctx): DigestSettings & { nextAt: string | null } {
  const s = stored(ctx);
  const v: DigestSettings =
    s === null ? DEFAULTS : { on: s.on, weekday: s.weekday, at: s.at, userIds: s.userIds };
  return { ...v, nextAt: s?.on === true ? nextSend(ctx, s).toISOString() : null };
}

export function saveDigestSettings(
  ctx: Ctx,
  input: unknown,
): DigestSettings & { nextAt: string | null } {
  const v = parseInput(digestSchema, input, 'weekly summary');
  const team = new Map(listUsers(ctx).map((u) => [u.id, u]));
  for (const id of v.userIds) {
    const u = team.get(id);
    if (u?.disabledAt !== null) {
      throw new SamError(
        'VALIDATION',
        'The summary goes only to people on the team who can sign in',
      );
    }
  }
  if (v.on && v.userIds.length === 0) {
    throw new SamError('VALIDATION', 'Choose who gets the weekly summary');
  }
  store(ctx, { ...v, userIds: [...new Set(v.userIds)], since: ctx.now().toISOString() });
  return getDigestSettings(ctx);
}

function nextSend(ctx: Ctx, s: Stored): Date {
  return nextRun(
    { type: 'schedule', every: 'week', weekday: s.weekday, at: s.at, segmentId: '-' },
    new Date(s.since),
    getSettings(ctx)?.timezone,
  );
}

/** The summary: last 7 days next to the 7 before, and what is waiting. */
export function buildDigest(ctx: Ctx): { subject: string; text: string; html: string } {
  const o = overview(ctx, { period: 'last_7_days' });
  const now = ctx.now().toISOString();
  const count = (sql: string, ...args: unknown[]) =>
    (ctx.db.prepare(sql).get(...args) as { n: number }).n;
  const waiting: [string, number][] = [
    [
      'Overdue tasks',
      count("SELECT count(*) AS n FROM tasks WHERE status = 'open' AND due_at < ?", now),
    ],
    [
      'Open support tickets',
      count("SELECT count(*) AS n FROM tickets WHERE status IN ('new', 'open')"),
    ],
    [
      'Overdue invoices',
      count(
        "SELECT count(*) AS n FROM invoices WHERE status = 'open' AND due_date < ?",
        now.slice(0, 10),
      ),
    ],
  ];
  const business = getSettings(ctx)?.businessName ?? 'SAM';
  const change = (c: number | null) =>
    c === null ? '' : ` (${c > 0 ? '+' : ''}${String(Math.round(c))}% on the week before)`;
  const lines = o.kpis.map((k) => `${k.label}: ${k.text}${change(k.change)}`);
  const todo = waiting.map(([label, n]) => `${label}: ${String(n)}`);
  const text = [
    `${business}: your week in SAM`,
    '',
    ...lines,
    '',
    'Waiting for you:',
    ...todo,
    '',
    'Open SAM for the details.',
  ].join('\n');
  const rows = (items: string[]) => items.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  const html =
    `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#222">` +
    `<h2>${escapeHtml(business)}: your week in SAM</h2><ul>${rows(lines)}</ul>` +
    `<h3>Waiting for you</h3><ul>${rows(todo)}</ul><p>Open SAM for the details.</p></body></html>`;
  return { subject: `${business}: your week in SAM`, text, html };
}

/** Sends the summary when its time has come (or straight away with `now`). */
export async function sendDigest(
  ctx: Ctx,
  transport: EmailTransport,
  options: { now?: boolean } = {},
): Promise<{ sent: number } | null> {
  const s = stored(ctx);
  if (s === null || (!options.now && (!s.on || nextSend(ctx, s) > ctx.now()))) return null;
  const settings = getSettings(ctx);
  if (settings === null) throw new SamError('VALIDATION', 'Fill in your business details first');
  const team = listUsers(ctx).filter((u) => s.userIds.includes(u.id) && u.disabledAt === null);
  if (team.length === 0) throw new SamError('VALIDATION', 'Choose who gets the weekly summary');
  // Marked first, so a failure does not send it again every few minutes.
  if (!options.now) store(ctx, { ...s, since: ctx.now().toISOString() });
  for (const u of team) {
    // Someone who sees only part of the records gets a summary of that part.
    const digest = seenByNow(ctx, u, buildDigest);
    const messageId = `${ctx.newId()}@sam.digest`;
    await transport.send({
      from: { name: settings.fromName, address: settings.fromEmail },
      to: u.email,
      subject: digest.subject,
      text: digest.text,
      html: digest.html,
      headers: { 'X-SAM-Message-Id': messageId },
      messageId,
    });
  }
  return { sent: team.length };
}

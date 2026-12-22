import { z } from 'zod';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import type { Ctx } from '../crm/context.js';
import { canSignIn } from '../crm/owners.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { seenByNow } from '../team/access.js';
import { getUser } from '../team/users.js';
import { describeSchedule, nextRun, type ScheduleTrigger } from '../workflows/schedule.js';
import { reportTable } from './reportFiles.js';
import { getReport, runReport } from './reports.js';

/**
 * Saved reports emailed to people on the team every day, week or month, from the business's
 * own mailbox. They never go to anyone outside the team.
 */
const scheduleSchema = z
  .object({
    reportId: z.string().min(1),
    every: z.enum(['day', 'week', 'month']),
    /** For a weekly one: 0 is Sunday … 6 is Saturday. */
    weekday: z.number().int().min(0).max(6).default(1),
    /** For a monthly one, up to 28 so that every month has it. */
    dayOfMonth: z.number().int().min(1).max(28).default(1),
    /** "HH:MM" in the business's time zone. */
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 08:00'),
    userIds: z.array(z.string().min(1)).min(1, 'choose who gets it').max(50),
  })
  .strict();
export type ReportScheduleInput = z.input<typeof scheduleSchema>;

export interface ReportSchedule {
  id: string;
  reportId: string;
  reportName: string;
  /** "every Monday at 08:00" */
  when: string;
  /** Who gets it: only people who can still sign in. */
  people: string[];
  nextAt: string;
}

interface Row {
  id: string;
  report_id: string;
  every: 'day' | 'week' | 'month';
  weekday: number;
  day_of_month: number;
  at: string;
  user_ids: string;
  /** When it last went out, or was made, so that each time sends once. */
  since: string;
}

const trigger = (r: Row): ScheduleTrigger => ({
  type: 'schedule',
  every: r.every,
  weekday: r.weekday,
  dayOfMonth: r.day_of_month,
  at: r.at,
  segmentId: '-',
});
const nextAt = (ctx: Ctx, r: Row) =>
  nextRun(trigger(r), new Date(r.since), getSettings(ctx)?.timezone);
const readers = (ctx: Ctx, r: Row) =>
  (JSON.parse(r.user_ids) as string[])
    .filter((id) => canSignIn(ctx, id))
    .map((id) => getUser(ctx, id));
const rowsOf = (ctx: Ctx) =>
  ctx.db.prepare('SELECT * FROM report_schedules ORDER BY created_at, id').all() as Row[];

export function listReportSchedules(ctx: Ctx): ReportSchedule[] {
  return rowsOf(ctx).map((r) => ({
    id: r.id,
    reportId: r.report_id,
    reportName: getReport(ctx, r.report_id).name,
    when: describeSchedule(trigger(r)),
    people: readers(ctx, r).map((u) => u.name),
    nextAt: nextAt(ctx, r).toISOString(),
  }));
}

export function addReportSchedule(ctx: Ctx, input: ReportScheduleInput): { id: string } {
  const v = parseInput(scheduleSchema, input, 'report schedule');
  getReport(ctx, v.reportId);
  if (v.userIds.some((id) => !canSignIn(ctx, id))) {
    throw new SamError('VALIDATION', 'Reports go only to people on the team who can sign in');
  }
  const id = ctx.newId();
  const now = ctx.now().toISOString();
  ctx.db
    .prepare(
      `INSERT INTO report_schedules (id, report_id, every, weekday, day_of_month, at, user_ids, since,
         created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.reportId,
      v.every,
      v.weekday,
      v.dayOfMonth,
      v.at,
      JSON.stringify([...new Set(v.userIds)]),
      now,
      now,
    );
  return { id };
}

export function deleteReportSchedule(ctx: Ctx, id: string): void {
  const res = ctx.db.prepare('DELETE FROM report_schedules WHERE id = ?').run(id);
  if (res.changes === 0) throw notFound('Report schedule', id);
}

const CELL = 'padding:4px 12px 4px 0;border-bottom:1px solid #ddd;text-align:';

/** Sends the reports whose time has come; returns how many emails went out. */
export async function sendDueReports(
  ctx: Ctx,
  transport: EmailTransport,
): Promise<{ sent: number }> {
  const settings = getSettings(ctx);
  const due = rowsOf(ctx).filter((r) => nextAt(ctx, r) <= ctx.now());
  if (due.length === 0) return { sent: 0 };
  if (settings === null) throw new SamError('VALIDATION', 'Fill in your business details first');
  let sent = 0;
  const failures: unknown[] = [];
  for (const r of due) {
    // Marked first, so a failure does not send it again every few minutes.
    ctx.db
      .prepare('UPDATE report_schedules SET since = ? WHERE id = ?')
      .run(ctx.now().toISOString(), r.id);
    try {
      const report = getReport(ctx, r.report_id);
      for (const u of readers(ctx, r)) {
        // Someone who sees only part of the records gets the report on that part.
        let t: ReturnType<typeof reportTable>;
        try {
          t = reportTable(seenByNow(ctx, u, (c) => runReport(c, report.definition, report.name)));
        } catch (e) {
          failures.push(e); // A field that is hidden from this person; the others still get theirs.
          continue;
        }
        const subject = `${settings.businessName}: ${report.name}`;
        const text = [
          report.name,
          t.period,
          '',
          ...t.rows.map(([key, ...cells]) => `${key ?? ''}: ${cells.filter(Boolean).join(' | ')}`),
          '',
          'Open SAM for the details.',
        ].join('\n');
        const line = (cells: string[], tag: 'th' | 'td') =>
          `<tr>${cells
            .map(
              (c, i) =>
                `<${tag} style="${CELL}${i === 0 ? 'left' : 'right'}">${escapeHtml(c)}</${tag}>`,
            )
            .join('')}</tr>`;
        const html =
          `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#222">` +
          `<h2>${escapeHtml(report.name)}</h2><p>${escapeHtml(t.period)}</p>` +
          `<table style="border-collapse:collapse">${line(t.head, 'th')}` +
          `${t.rows.map((cells) => line(cells, 'td')).join('')}</table>` +
          `<p>Open SAM for the details.</p></body></html>`;
        const messageId = `${ctx.newId()}@sam.report`;
        await transport.send({
          from: { name: settings.fromName, address: settings.fromEmail },
          to: u.email,
          subject,
          text,
          html,
          headers: { 'X-SAM-Message-Id': messageId },
          messageId,
        });
        sent += 1;
      }
    } catch (e) {
      failures.push(e); // One report's trouble must not hold up the others.
    }
  }
  if (failures.length > 0) throw failures[0];
  return { sent };
}

import type { Ctx } from '../crm/context.js';
import { getWorkflow } from './store.js';

/** How an automation has been doing lately, for its own page and the list of automations. */
export const RESULT_DAYS = 30;
const MAX_FAILURES = 5;

export interface WorkflowResults {
  days: number;
  /** Runs that started in the period. */
  started: number;
  /** Runs that ended well in the period: at the last step, or early because a stop rule was met. */
  finished: number;
  failed: number;
  /** Finished out of all that ended, in percent; null when none has ended yet. */
  successRate: number | null;
  /** The middle time from start to finish of the finished runs, in minutes. */
  typicalMinutes: number | null;
  /** What went wrong most often, and at which step. */
  failures: { nodeId: string | null; message: string; count: number }[];
}

const since = (ctx: Ctx) => new Date(ctx.now().getTime() - RESULT_DAYS * 86_400_000).toISOString();

const rate = (finished: number, failed: number) =>
  finished + failed === 0 ? null : Math.round((100 * finished) / (finished + failed));

export function workflowResults(ctx: Ctx, id: string): WorkflowResults {
  getWorkflow(ctx, id);
  const from = since(ctx);
  const { started } = ctx.db
    .prepare(
      'SELECT COUNT(*) AS started FROM enrollments WHERE workflow_id = ? AND started_at >= ?',
    )
    .get(id, from) as { started: number };
  const ended = ctx.db
    .prepare(
      `SELECT status, started_at, finished_at FROM enrollments
       WHERE workflow_id = ? AND status <> 'active' AND finished_at >= ?`,
    )
    .all(id, from) as { status: string; started_at: string; finished_at: string }[];
  const times = ended
    .filter((e) => e.status !== 'failed')
    .map((e) => (Date.parse(e.finished_at) - Date.parse(e.started_at)) / 60_000)
    .sort((a, b) => a - b);
  const middle = times.length / 2;
  const typical =
    times.length === 0
      ? null
      : ((times[Math.ceil(middle) - 1] ?? 0) + (times[Math.floor(middle)] ?? 0)) / 2;
  const failures = ctx.db
    .prepare(
      `SELECT s.node_id AS nodeId,
              substr(coalesce(json_extract(s.detail, '$.error'), json_extract(s.detail, '$.reason'), ''), 1, 300) AS message,
              COUNT(DISTINCT e.id) AS count
       FROM enrollments e JOIN enrollment_steps s ON s.enrollment_id = e.id
       WHERE e.workflow_id = ? AND s.outcome = 'failed' AND s.at >= ?
       GROUP BY 1, 2 ORDER BY count DESC, max(s.at) DESC LIMIT ?`,
    )
    .all(id, from, MAX_FAILURES) as WorkflowResults['failures'];
  const failed = ended.length - times.length;
  return {
    days: RESULT_DAYS,
    started,
    finished: times.length,
    failed,
    successRate: rate(times.length, failed),
    typicalMinutes: typical === null ? null : Math.round(typical),
    failures,
  };
}

/** The success rate of every automation that ended a run in the period, by its id. */
export function successRates(ctx: Ctx): Record<string, number> {
  const rows = ctx.db
    .prepare(
      `SELECT workflow_id AS id, SUM(status <> 'failed') AS finished, SUM(status = 'failed') AS failed
       FROM enrollments WHERE status <> 'active' AND finished_at >= ? GROUP BY workflow_id`,
    )
    .all(since(ctx)) as { id: string; finished: number; failed: number }[];
  return Object.fromEntries(rows.map((r) => [r.id, rate(r.finished, r.failed) ?? 0]));
}

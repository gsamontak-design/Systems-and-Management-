import { z } from 'zod';
import { SamError } from '../errors.js';
import { businessDate } from '../revenue/documents.js';
import { wallTime, zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { getTask, updateTask, type Task } from './activities.js';
import { timestamp, type Ctx } from './context.js';
import { getProject, listProjects, projectTasks } from './projects.js';
import { parseInput } from './validation.js';

/** A bar on the timeline: a project, or a task of one project. One end may be missing. */
export interface TimelineBar {
  id: string;
  kind: 'project' | 'task';
  name: string;
  startsOn: string | null;
  endsOn: string | null;
  done: boolean;
  /** Tasks it waits for that are not done, by name. */
  waitsFor: string[];
}

/** The projects that are not done, or everything in one project, by when they start. */
export function projectTimeline(ctx: Ctx, projectId?: string): TimelineBar[] {
  const starts = ctx.db.prepare('SELECT starts_on FROM tasks WHERE id = ?').pluck();
  const project = (p: ReturnType<typeof getProject>): TimelineBar => ({
    id: p.id,
    kind: 'project',
    name: p.name,
    startsOn: p.startsOn,
    endsOn: p.dueOn,
    done: p.status === 'done',
    waitsFor: [],
  });
  const first = (b: TimelineBar) => b.startsOn ?? b.endsOn ?? '9999';
  const sorted = (bars: TimelineBar[]) =>
    bars.sort((a, b) => (first(a) < first(b) ? -1 : first(a) > first(b) ? 1 : 0));
  if (projectId === undefined) {
    return sorted(
      listProjects(ctx)
        .filter((p) => p.status !== 'done')
        .map(project),
    );
  }
  return [
    project(getProject(ctx, projectId)),
    ...sorted(
      projectTasks(ctx, projectId).map((t) => ({
        id: t.id,
        kind: 'task',
        name: t.title,
        startsOn: (starts.get(t.id) as string | null | undefined) ?? null,
        endsOn: t.dueAt === null ? null : businessDate(ctx, new Date(t.dueAt)),
        done: t.status === 'done',
        waitsFor: t.waitsFor.filter((w) => !w.done).map((w) => w.title),
      })),
    ),
  ];
}

const day = z.iso.date().nullable();
const datesSchema = z.object({ startsOn: day, endsOn: day }).strict();

/** When work on a task starts and when it is due. The time of day it is due stays the same. */
export function setTaskDates(ctx: Ctx, id: string, input: z.input<typeof datesSchema>): Task {
  const v = parseInput(datesSchema, input, 'dates');
  if (v.startsOn !== null && v.endsOn !== null && v.endsOn < v.startsOn) {
    throw new SamError('VALIDATION', 'A task can not be due before it starts');
  }
  const t = getTask(ctx, id);
  const was = t.dueAt === null ? null : businessDate(ctx, new Date(t.dueAt));
  return ctx.db.transaction(() => {
    if (was !== v.endsOn) {
      const zone = getSettings(ctx)?.timezone ?? 'UTC';
      const time = t.dueAt === null ? { h: 9, mi: 0 } : wallTime(new Date(t.dueAt), zone);
      const [y = 0, m = 0, d = 0] = (v.endsOn ?? '').split('-').map(Number);
      updateTask(ctx, id, {
        dueAt:
          v.endsOn === null
            ? null
            : zonedTime({ y, m, d, h: time.h, mi: time.mi }, zone).toISOString(),
      });
    }
    ctx.db
      .prepare('UPDATE tasks SET starts_on = ?, updated_at = ? WHERE id = ?')
      .run(v.startsOn, timestamp(ctx), id);
    return getTask(ctx, id);
  })();
}

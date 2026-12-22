import { z } from 'zod';
import { SamError } from '../errors.js';
import { addDays, businessDate, businessToday } from '../revenue/documents.js';
import { zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { createTask, TASK_PRIORITIES, updateTask } from './activities.js';
import { timestamp, type Ctx } from './context.js';
import {
  createProject,
  getProject,
  projectTasks,
  type CreateProjectInput,
  type Project,
} from './projects.js';
import { notFound, parseInput } from './validation.js';

/**
 * Project templates: the same list of tasks for every job of a kind, with dates counted from
 * the day the project starts.
 */
const MAX_TASKS = 200;
const place = z.number().int().min(0).max(MAX_TASKS);
const taskSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    details: z.string().trim().max(10_000).nullable().default(null),
    priority: z.enum(TASK_PRIORITIES).default('normal'),
    type: z.string().trim().min(1).max(40).nullable().default(null),
    /** Due this many days after the project starts; null for no date. */
    afterDays: z.number().int().min(0).max(3650).nullable().default(null),
    /** The place (from 0) in the list of the task it is a step of. */
    stepOf: place.nullable().default(null),
    /** The places of the tasks it waits for. */
    waitsFor: z.array(place).max(50).default([]),
  })
  .strict();
const templateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    tasks: z.array(taskSchema).min(1, 'add at least one task').max(MAX_TASKS),
  })
  .strict()
  .superRefine((v, c) => {
    v.tasks.forEach((t, i) => {
      const parent = t.stepOf === null ? undefined : v.tasks[t.stepOf];
      const wrongStep = t.stepOf !== null && (t.stepOf === i || parent?.stepOf !== null);
      if (wrongStep || t.waitsFor.some((w) => w === i || v.tasks[w] === undefined)) {
        c.addIssue({
          code: 'custom',
          path: ['tasks', i],
          message: `“${t.title}” points to a task that can't be used`,
        });
      }
    });
  });
export type ProjectTemplateInput = z.input<typeof templateSchema>;
export type TemplateTask = z.output<typeof taskSchema>;

export interface ProjectTemplate {
  id: string;
  name: string;
  tasks: TemplateTask[];
  createdAt: string;
  updatedAt: string;
}
interface Row {
  id: string;
  name: string;
  tasks: string;
  created_at: string;
  updated_at: string;
}
const fromRow = (r: Row): ProjectTemplate => ({
  id: r.id,
  name: r.name,
  tasks: JSON.parse(r.tasks) as TemplateTask[],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function listProjectTemplates(ctx: Ctx): ProjectTemplate[] {
  return (
    ctx.db.prepare('SELECT * FROM project_templates ORDER BY lower(name)').all() as Row[]
  ).map(fromRow);
}

export function getProjectTemplate(ctx: Ctx, id: string): ProjectTemplate {
  const row = ctx.db.prepare('SELECT * FROM project_templates WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Project template', id);
  return fromRow(row);
}

/** Saves a new template, or changes the one with this id. */
export function saveProjectTemplate(
  ctx: Ctx,
  input: ProjectTemplateInput,
  id?: string,
): ProjectTemplate {
  const v = parseInput(templateSchema, input, 'project template');
  if (id !== undefined) getProjectTemplate(ctx, id);
  const taken = ctx.db
    .prepare('SELECT 1 FROM project_templates WHERE lower(name) = lower(?) AND id IS NOT ?')
    .get(v.name, id ?? null);
  if (taken !== undefined) {
    throw new SamError('CONFLICT', `There is already a template called “${v.name}”`);
  }
  const key = id ?? ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO project_templates (id, name, tasks, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, tasks = excluded.tasks,
         updated_at = excluded.updated_at`,
    )
    .run(key, v.name, JSON.stringify(v.tasks), at, at);
  return getProjectTemplate(ctx, key);
}

export function deleteProjectTemplate(ctx: Ctx, id: string): void {
  getProjectTemplate(ctx, id);
  ctx.db.prepare('DELETE FROM project_templates WHERE id = ?').run(id);
}

/** Keeps a project's tasks as a template, their dates counted from the day it started. */
export function templateFromProject(ctx: Ctx, projectId: string, name: string): ProjectTemplate {
  const project = getProject(ctx, projectId);
  const start = Date.parse(project.startsOn ?? businessDate(ctx, new Date(project.createdAt)));
  // Oldest first, as they were added.
  const tasks = projectTasks(ctx, projectId).sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
  if (tasks.length === 0) throw new SamError('VALIDATION', 'Add tasks to the project first');
  const at = new Map(tasks.map((t, i) => [t.id, i]));
  return saveProjectTemplate(ctx, {
    name,
    tasks: tasks.map((t) => ({
      title: t.title,
      details: t.details,
      priority: t.priority,
      type: t.type,
      afterDays:
        t.dueAt === null
          ? null
          : Math.max(
              0,
              Math.round((Date.parse(businessDate(ctx, new Date(t.dueAt))) - start) / 86_400_000),
            ),
      stepOf: at.get(t.parentId ?? '') ?? null,
      waitsFor: t.waitsFor.flatMap((w) => at.get(w.id) ?? []),
    })),
  });
}

/** Starts a project with the template's tasks, given to the project's owner. */
export function projectFromTemplate(
  ctx: Ctx,
  templateId: string,
  input: CreateProjectInput,
): Project {
  const template = getProjectTemplate(ctx, templateId);
  const zone = getSettings(ctx)?.timezone ?? 'UTC';
  return ctx.db.transaction(() => {
    const project = createProject(ctx, {
      ...input,
      startsOn: input.startsOn ?? businessToday(ctx),
    });
    const start = project.startsOn ?? businessToday(ctx);
    const ids = new Map<number, string>();
    const add = (t: TemplateTask, i: number, parentId: string | null) => {
      const [y = 0, m = 1, d = 1] = addDays(start, t.afterDays ?? 0)
        .split('-')
        .map(Number);
      const task = createTask(ctx, {
        title: t.title,
        details: t.details,
        priority: t.priority,
        type: t.type,
        dueAt:
          t.afterDays === null ? null : zonedTime({ y, m, d, h: 9, mi: 0 }, zone).toISOString(),
        projectId: project.id,
        contactId: project.contactId,
        companyId: project.companyId,
        dealId: project.dealId,
        ownerId: project.ownerId,
        parentId,
      });
      ids.set(i, task.id);
    };
    template.tasks.forEach((t, i) => {
      if (t.stepOf === null) add(t, i, null);
    });
    template.tasks.forEach((t, i) => {
      if (t.stepOf !== null) add(t, i, ids.get(t.stepOf) ?? null);
    });
    template.tasks.forEach((t, i) => {
      const id = ids.get(i);
      if (id === undefined || t.waitsFor.length === 0) return;
      updateTask(ctx, id, { waitsFor: t.waitsFor.flatMap((w) => ids.get(w) ?? []) });
    });
    return getProject(ctx, project.id);
  })();
}

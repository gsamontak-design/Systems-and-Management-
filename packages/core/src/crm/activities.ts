import { z } from 'zod';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { getDeal } from './deals.js';
import { getProject } from './projects.js';
import { DEFAULT_PAGE_SIZE, toPage, type Page } from './pagination.js';
import { madeByAi } from './history.js';
import { notFound, parseInput } from './validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { whoCovers } from '../team/away.js';
import { findMentions } from '../team/mentions.js';
import { makesCircle } from '../util/circle.js';
import { applyCustomValues, type CustomValues } from './customFields.js';
import { canSignIn, checkOwner } from './owners.js';

/**
 * Tasks (things to do, with a due date and a reminder) and notes (things to remember), on a
 * contact, company or deal. Both show on the record's timeline.
 */
export const TASK_PRIORITIES = ['low', 'normal', 'high'] as const;
export const TASK_REPEATS = ['day', 'week', 'month'] as const;
export type TaskRepeat = (typeof TASK_REPEATS)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface Links {
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
}

export interface Task extends Links {
  id: string;
  title: string;
  details: string | null;
  status: 'open' | 'done';
  priority: TaskPriority;
  dueAt: string | null;
  remindAt: string | null;
  remindedAt: string | null;
  /** Comes back every day, week or month: done, the next one is made. */
  repeat: TaskRepeat | null;
  /** The project it is part of, if any. */
  projectId: string | null;
  /** Which AI made it (and who approved that), or null when people did. */
  madeByAi: string | null;
  /** Who does it; null is anyone on the team. */
  ownerId: string | null;
  /** The kind of task, from the team's own list (see taskTypes.ts). */
  type: string | null;
  custom: CustomValues;
  /** The bigger task it is a step of, if any. */
  parentId: string | null;
  parentTitle: string | null;
  steps: { done: number; total: number };
  /** Tasks that must be done before this one can start. */
  waitsFor: { id: string; title: string; done: boolean }[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

interface TaskRow {
  id: string;
  title: string;
  details: string | null;
  status: 'open' | 'done';
  priority: TaskPriority;
  due_at: string | null;
  remind_at: string | null;
  reminded_at: string | null;
  repeat: TaskRepeat | null;
  repeated_to: string | null;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  project_id: string | null;
  made_by_ai: string | null;
  owner_id: string | null;
  type: string | null;
  custom: string;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}
/** A task as `TASK_SELECT` reads it, with what it hangs together with. */
interface FullTaskRow extends TaskRow {
  parent_title: string | null;
  steps_done: number;
  steps_total: number;
  waits_for: string;
}

const TASK_SELECT = `SELECT t.*,
    (SELECT p.title FROM tasks p WHERE p.id = t.parent_id) AS parent_title,
    (SELECT count(*) FROM tasks s WHERE s.parent_id = t.id) AS steps_total,
    (SELECT count(*) FROM tasks s WHERE s.parent_id = t.id AND s.status = 'done') AS steps_done,
    (SELECT json_group_array(json_object('id', w.id, 'title', w.title, 'done', w.status = 'done'))
     FROM task_waits tw JOIN tasks w ON w.id = tw.waits_for_id WHERE tw.task_id = t.id) AS waits_for
  FROM tasks t`;
/** True (in SQL) while a task `t` waits for one that is not done. */
const WAITING = `EXISTS (SELECT 1 FROM task_waits tw JOIN tasks w ON w.id = tw.waits_for_id
  WHERE tw.task_id = t.id AND w.status = 'open')`;

const taskFromRow = (r: FullTaskRow): Task => ({
  id: r.id,
  title: r.title,
  details: r.details,
  status: r.status,
  priority: r.priority,
  dueAt: r.due_at,
  remindAt: r.remind_at,
  remindedAt: r.reminded_at,
  repeat: r.repeat,
  contactId: r.contact_id,
  companyId: r.company_id,
  dealId: r.deal_id,
  projectId: r.project_id,
  madeByAi: r.made_by_ai,
  ownerId: r.owner_id,
  type: r.type,
  custom: JSON.parse(r.custom) as CustomValues,
  parentId: r.parent_id,
  parentTitle: r.parent_title,
  steps: { done: r.steps_done, total: r.steps_total },
  waitsFor: (JSON.parse(r.waits_for) as { id: string; title: string; done: number }[]).map((w) => ({
    ...w,
    done: w.done === 1,
  })),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  completedAt: r.completed_at,
});

const when = z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString());
const linkFields = {
  contactId: z.string().min(1).nullish(),
  companyId: z.string().min(1).nullish(),
  dealId: z.string().min(1).nullish(),
};

const taskCreate = z
  .object({
    title: z.string().trim().min(1).max(200),
    details: z.string().trim().max(5000).nullish(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    dueAt: when.nullish(),
    remindAt: when.nullish(),
    repeat: z.enum(TASK_REPEATS).nullish(),
    projectId: z.string().min(1).nullish(),
    /** While they are away, a new task goes to their stand-in. */
    ownerId: z.string().min(1).nullish(),
    type: z.string().trim().min(1).max(40).nullish(),
    /** Own fields. Left out (by automations, say), even required ones may stay empty. */
    custom: z.record(z.string(), z.unknown()).optional(),
    /** Makes it a step of this task, for the same customer and project unless given. */
    parentId: z.string().min(1).nullish(),
    /** The tasks that must be done before this one can start. */
    waitsFor: z.array(z.string().min(1)).max(50).optional(),
    ...linkFields,
  })
  .strict();
export type TaskInput = z.input<typeof taskCreate>;
export type TaskPatch = Partial<Omit<TaskInput, 'contactId' | 'companyId' | 'dealId' | 'parentId'>>;

function checkLinks(
  ctx: Ctx,
  links: Partial<Record<keyof Links, string | null | undefined>>,
): Links {
  const contactId = links.contactId ?? null;
  const companyId = links.companyId ?? null;
  const dealId = links.dealId ?? null;
  if (contactId !== null) getContact(ctx, contactId);
  if (companyId !== null) getCompany(ctx, companyId);
  if (dealId !== null) getDeal(ctx, dealId);
  return { contactId, companyId, dealId };
}

/** Puts an event on the timelines of everything the task or note belongs to. */
export function recordOn(
  ctx: Ctx,
  links: Links,
  type: string,
  properties: Record<string, unknown>,
): void {
  if (links.contactId === null && links.companyId === null && links.dealId === null) return;
  recordEvent(ctx, {
    type,
    source: 'system',
    properties,
    ...(links.contactId === null ? {} : { contactId: links.contactId }),
    ...(links.companyId === null ? {} : { companyId: links.companyId }),
    ...(links.dealId === null ? {} : { dealId: links.dealId }),
  });
}

export function getTask(ctx: Ctx, id: string): Task {
  const row = ctx.db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id) as FullTaskRow | undefined;
  if (row === undefined) throw notFound('Task', id);
  return taskFromRow(row);
}

/** The task a new step belongs to: open, and not a step itself. */
function getParent(ctx: Ctx, id: string): Task {
  const parent = getTask(ctx, id);
  if (parent.parentId !== null) {
    throw new SamError('VALIDATION', 'A step can not have steps of its own');
  }
  if (parent.status === 'done') {
    throw new SamError('CONFLICT', `“${parent.title}” is done. Open it again to add a step`);
  }
  return parent;
}

/** Sets which tasks this one waits for. A task also waits for its own steps. */
function setWaits(ctx: Ctx, id: string, waitsFor: readonly string[]): void {
  ctx.db.prepare('DELETE FROM task_waits WHERE task_id = ?').run(id);
  const others = [...new Set(waitsFor)];
  if (others.length === 0) return;
  for (const other of others) getTask(ctx, other);
  const waits = ctx.db
    .prepare(
      `SELECT task_id, waits_for_id FROM task_waits
       UNION ALL SELECT parent_id, id FROM tasks WHERE parent_id IS NOT NULL`,
    )
    .raw()
    .all() as [string, string][];
  const add = ctx.db.prepare('INSERT INTO task_waits (task_id, waits_for_id) VALUES (?, ?)');
  for (const other of others) {
    if (makesCircle(waits, id, other)) {
      throw new SamError(
        'VALIDATION',
        `This task can not wait for “${getTask(ctx, other).title}”: they would wait for each other and never start`,
      );
    }
    add.run(id, other);
  }
}

export function createTask(ctx: Ctx, input: TaskInput): Task {
  const v = parseInput(taskCreate, input, 'task');
  if (v.repeat != null && v.dueAt == null) throw needsDue();
  const parent = v.parentId == null ? null : getParent(ctx, v.parentId);
  const links = checkLinks(ctx, {
    contactId: v.contactId ?? parent?.contactId,
    companyId: v.companyId ?? parent?.companyId,
    dealId: v.dealId ?? parent?.dealId,
  });
  if (v.projectId != null) getProject(ctx, v.projectId);
  checkOwner(ctx, v.ownerId);
  const at = timestamp(ctx);
  const row: TaskRow = {
    id: ctx.newId(),
    title: v.title,
    details: v.details ?? null,
    status: 'open',
    priority: v.priority ?? 'normal',
    due_at: v.dueAt ?? null,
    remind_at: v.remindAt ?? null,
    reminded_at: null,
    repeat: v.repeat ?? null,
    repeated_to: null,
    contact_id: links.contactId,
    company_id: links.companyId,
    deal_id: links.dealId,
    project_id: v.projectId ?? parent?.projectId ?? null,
    owner_id: v.ownerId == null ? null : (whoCovers(ctx, v.ownerId) ?? v.ownerId),
    type: v.type ?? null,
    custom:
      v.custom === undefined ? '{}' : JSON.stringify(applyCustomValues(ctx, 'task', {}, v.custom)),
    parent_id: parent?.id ?? null,
    made_by_ai: madeByAi(ctx),
    created_at: at,
    updated_at: at,
    completed_at: null,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO tasks (id, title, details, status, priority, due_at, remind_at, reminded_at,
           repeat, repeated_to, contact_id, company_id, deal_id, project_id, made_by_ai,
           owner_id, type, custom, parent_id, created_at, updated_at, completed_at)
         VALUES (@id, @title, @details, @status, @priority, @due_at, @remind_at, @reminded_at,
           @repeat, @repeated_to, @contact_id, @company_id, @deal_id, @project_id, @made_by_ai,
           @owner_id, @type, @custom, @parent_id, @created_at, @updated_at, @completed_at)`,
      )
      .run(row);
    if (v.waitsFor !== undefined) setWaits(ctx, row.id, v.waitsFor);
    recordOn(ctx, links, 'task.created', { taskId: row.id, title: row.title, dueAt: row.due_at });
  })();
  return getTask(ctx, row.id);
}

const taskPatch = taskCreate
  .omit({ contactId: true, companyId: true, dealId: true, parentId: true })
  .partial();

export function updateTask(ctx: Ctx, id: string, patch: TaskPatch): Task {
  const current = getTask(ctx, id);
  const v = parseInput(taskPatch, patch, 'task');
  const remindAt = v.remindAt === undefined ? current.remindAt : v.remindAt;
  const dueAt = v.dueAt === undefined ? current.dueAt : v.dueAt;
  const repeat = v.repeat === undefined ? current.repeat : v.repeat;
  if (repeat !== null && dueAt === null) throw needsDue();
  if (v.projectId != null) getProject(ctx, v.projectId);
  if (v.ownerId !== current.ownerId) checkOwner(ctx, v.ownerId);
  const custom =
    v.custom === undefined
      ? current.custom
      : applyCustomValues(ctx, 'task', current.custom, v.custom);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE tasks SET title = ?, details = ?, priority = ?, due_at = ?, remind_at = ?,
         reminded_at = ?, repeat = ?, project_id = ?, owner_id = ?, type = ?, custom = ?,
         updated_at = ? WHERE id = ?`,
      )
      .run(
        v.title ?? current.title,
        v.details === undefined ? current.details : v.details,
        v.priority ?? current.priority,
        dueAt,
        remindAt,
        // A new reminder time means a new reminder.
        remindAt === current.remindAt ? current.remindedAt : null,
        repeat,
        v.projectId === undefined ? current.projectId : v.projectId,
        v.ownerId === undefined ? current.ownerId : v.ownerId,
        v.type === undefined ? current.type : v.type,
        JSON.stringify(custom),
        timestamp(ctx),
        id,
      );
    if (v.waitsFor !== undefined) setWaits(ctx, id, v.waitsFor);
  })();
  return getTask(ctx, id);
}

const needsDue = () => new SamError('VALIDATION', 'A repeating task needs a due date');

/** One step later: the same time a day, week or month on (the 31st becomes the month's last day). */
function later(iso: string, repeat: TaskRepeat): Date {
  const d = new Date(iso);
  if (repeat === 'day') d.setUTCDate(d.getUTCDate() + 1);
  else if (repeat === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return d;
}

/** Makes the next one of a repeating task, with the same steps, due after now, once per task. */
function repeatTask(ctx: Ctx, row: TaskRow): void {
  if (row.repeat === null || row.due_at === null || row.repeated_to !== null) return;
  const now = ctx.now().getTime();
  let due = later(row.due_at, row.repeat);
  for (let i = 0; i < 1000 && due.getTime() <= now; i++) due = later(due.toISOString(), row.repeat);
  const shift = due.getTime() - new Date(row.due_at).getTime();
  const moved = (iso: string | null) =>
    iso === null ? null : new Date(new Date(iso).getTime() + shift).toISOString();
  const copy = (from: TaskRow, repeat: TaskRepeat | null, parentId: string | null): string => {
    const next = createTask(ctx, {
      title: from.title,
      details: from.details,
      priority: from.priority,
      dueAt: moved(from.due_at),
      remindAt: moved(from.remind_at),
      repeat,
      contactId: from.contact_id,
      companyId: from.company_id,
      dealId: from.deal_id,
      projectId: from.project_id,
      ownerId: from.owner_id !== null && canSignIn(ctx, from.owner_id) ? from.owner_id : null,
      type: from.type,
      parentId,
    });
    // As they were, even if the fields have changed since.
    ctx.db.prepare('UPDATE tasks SET custom = ? WHERE id = ?').run(from.custom, next.id);
    return next.id;
  };
  const nextId = copy(row, row.repeat, row.parent_id);
  const steps = ctx.db.prepare('SELECT * FROM tasks WHERE parent_id = ? ORDER BY id').all(row.id);
  for (const step of steps as TaskRow[]) copy(step, null, nextId);
  ctx.db.prepare('UPDATE tasks SET repeated_to = ? WHERE id = ?').run(nextId, row.id);
}

/** Refuses to finish a task while something it needs first is still open. */
function checkReady(task: Task): void {
  const first = task.waitsFor.find((w) => !w.done);
  if (first !== undefined) {
    throw new SamError('CONFLICT', `Finish “${first.title}” first: “${task.title}” waits for it`);
  }
  const left = task.steps.total - task.steps.done;
  if (left > 0) {
    throw new SamError(
      'CONFLICT',
      `“${task.title}” still has ${left === 1 ? 'a step' : `${String(left)} steps`} to finish`,
    );
  }
}

export function setTaskDone(ctx: Ctx, id: string, done: boolean): Task {
  const task = getTask(ctx, id);
  if ((task.status === 'done') === done) return task;
  if (done) checkReady(task);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare('UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?')
      .run(done ? 'done' : 'open', done ? at : null, at, id);
    recordOn(ctx, task, done ? 'task.completed' : 'task.reopened', {
      taskId: id,
      title: task.title,
    });
    if (done) {
      repeatTask(ctx, ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow);
    }
  })();
  return getTask(ctx, id);
}

export function deleteTask(ctx: Ctx, id: string): void {
  getTask(ctx, id);
  ctx.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}

const listTaskOptions = z
  .object({
    status: z.enum(['open', 'done']).optional(),
    /** Only tasks due before this time (e.g. now, for "overdue"). */
    dueBefore: when.optional(),
    contactId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    /** The steps of this task. */
    parentId: z.string().min(1).optional(),
    /** A team member's id, or "none" for tasks nobody in particular does. */
    ownerId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    after: z.string().min(1).optional(),
  })
  .strict();

/** Tasks, earliest due first (tasks without a due date last). */
export function listTasks(ctx: Ctx, options: z.input<typeof listTaskOptions> = {}): Page<Task> {
  const o = parseInput(listTaskOptions, options, 'task list');
  const where: string[] = [];
  const params: (string | number)[] = [];
  const add = (sql: string, value: string | undefined) => {
    if (value === undefined) return;
    where.push(sql);
    params.push(value);
  };
  add('status = ?', o.status);
  add('due_at < ?', o.dueBefore);
  add('contact_id = ?', o.contactId);
  add('company_id = ?', o.companyId);
  add('deal_id = ?', o.dealId);
  add('project_id = ?', o.projectId);
  add('parent_id = ?', o.parentId);
  add(o.ownerId === 'none' ? "(owner_id IS NULL AND ? = 'none')" : 'owner_id = ?', o.ownerId);
  // Keyset paging on (due date with blanks last, id).
  const sortKey = "coalesce(due_at, '9999')";
  if (o.after !== undefined) {
    const cursor = getTask(ctx, o.after);
    where.push(`(${sortKey}, id) > (?, ?)`);
    params.push(cursor.dueAt ?? '9999', cursor.id);
  }
  const limit = o.limit ?? DEFAULT_PAGE_SIZE;
  const rows = ctx.db
    .prepare(
      `${TASK_SELECT} ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ${sortKey}, id LIMIT ?`,
    )
    .all(...params, limit + 1) as FullTaskRow[];
  return toPage(rows, limit, taskFromRow);
}

/**
 * Open tasks whose reminder time has come and that haven't been reminded yet. Each is
 * marked reminded and gets a "task.reminder" event, so it is returned only once. A task
 * that waits for another is reminded of once it can start.
 */
export function takeDueReminders(ctx: Ctx): Task[] {
  const now = timestamp(ctx);
  return ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare(
        `${TASK_SELECT} WHERE status = 'open' AND reminded_at IS NULL
           AND remind_at IS NOT NULL AND remind_at <= ? AND NOT ${WAITING} ORDER BY remind_at, id`,
      )
      .all(now) as FullTaskRow[];
    const mark = ctx.db.prepare('UPDATE tasks SET reminded_at = ? WHERE id = ?');
    for (const r of rows) {
      mark.run(now, r.id);
      const about = { taskId: r.id, title: r.title, dueAt: r.due_at, userId: r.owner_id };
      const links = taskFromRow(r);
      if (links.contactId ?? links.companyId ?? links.dealId) {
        recordOn(ctx, links, 'task.reminder', about);
      } else {
        // An event needs something to be about; this one is about the task itself.
        recordEvent(ctx, {
          type: 'task.reminder',
          source: 'system',
          anonymousId: `task:${r.id}`,
          properties: about,
        });
      }
    }
    return rows.map((r) => taskFromRow({ ...r, reminded_at: now }));
  })();
}

export interface Note extends Links {
  id: string;
  body: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

interface NoteRow {
  id: string;
  body: string;
  pinned: number;
  contact_id: string | null;
  company_id: string | null;
  deal_id: string | null;
  created_at: string;
  updated_at: string;
}

const noteFromRow = (r: NoteRow): Note => ({
  id: r.id,
  body: r.body,
  pinned: r.pinned === 1,
  contactId: r.contact_id,
  companyId: r.company_id,
  dealId: r.deal_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const noteCreate = z
  .object({
    body: z.string().trim().min(1).max(20_000),
    pinned: z.boolean().optional(),
    ...linkFields,
  })
  .strict();

export function getNote(ctx: Ctx, id: string): Note {
  const row = ctx.db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as NoteRow | undefined;
  if (row === undefined) throw notFound('Note', id);
  return noteFromRow(row);
}

export function addNote(ctx: Ctx, input: z.input<typeof noteCreate>): Note {
  const v = parseInput(noteCreate, input, 'note');
  const links = checkLinks(ctx, v);
  if (links.contactId === null && links.companyId === null && links.dealId === null) {
    throw new SamError('VALIDATION', 'A note needs a contact, company or deal');
  }
  const at = timestamp(ctx);
  const row: NoteRow = {
    id: ctx.newId(),
    body: v.body,
    pinned: v.pinned === true ? 1 : 0,
    contact_id: links.contactId,
    company_id: links.companyId,
    deal_id: links.dealId,
    created_at: at,
    updated_at: at,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO notes (id, body, pinned, contact_id, company_id, deal_id, created_at, updated_at)
         VALUES (@id, @body, @pinned, @contact_id, @company_id, @deal_id, @created_at, @updated_at)`,
      )
      .run(row);
    recordOn(ctx, links, 'note.added', { noteId: row.id, preview: row.body.slice(0, 140) });
    const mentioned = findMentions(ctx, row.body);
    if (mentioned.length > 0) {
      recordOn(ctx, links, 'team.mentioned', {
        noteId: row.id,
        userIds: mentioned.map((m) => m.id),
        by: ctx.actor?.name ?? null,
        preview: row.body.slice(0, 200),
      });
    }
  })();
  return noteFromRow(row);
}

export function updateNote(ctx: Ctx, id: string, patch: { body?: string; pinned?: boolean }): Note {
  const current = getNote(ctx, id);
  const v = parseInput(noteCreate.pick({ body: true, pinned: true }).partial(), patch, 'note');
  ctx.db
    .prepare('UPDATE notes SET body = ?, pinned = ?, updated_at = ? WHERE id = ?')
    .run(v.body ?? current.body, (v.pinned ?? current.pinned) ? 1 : 0, timestamp(ctx), id);
  return getNote(ctx, id);
}

export function deleteNote(ctx: Ctx, id: string): void {
  getNote(ctx, id);
  ctx.db.prepare('DELETE FROM notes WHERE id = ?').run(id);
}

/** Notes on a record, pinned first, then newest first. */
export function listNotes(
  ctx: Ctx,
  on: { contactId: string } | { companyId: string } | { dealId: string },
): Note[] {
  const [column, value] =
    'contactId' in on
      ? ['contact_id', on.contactId]
      : 'companyId' in on
        ? ['company_id', on.companyId]
        : ['deal_id', on.dealId];
  return (
    ctx.db
      .prepare(`SELECT * FROM notes WHERE ${column} = ? ORDER BY pinned DESC, id DESC`)
      .all(value) as NoteRow[]
  ).map(noteFromRow);
}

/** What the public API's description is made from. */
export const taskSchemas = { create: taskCreate, update: taskPatch, list: listTaskOptions };
export const noteSchemas = {
  create: noteCreate,
  update: noteCreate.pick({ body: true, pinned: true }).partial(),
};

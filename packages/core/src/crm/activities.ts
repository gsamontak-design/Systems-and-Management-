import { z } from 'zod';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { getDeal } from './deals.js';
import { getProject } from './projects.js';
import { DEFAULT_PAGE_SIZE, toPage, type Page } from './pagination.js';
import { notFound, parseInput } from './validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { findMentions } from '../team/mentions.js';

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
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

const taskFromRow = (r: TaskRow): Task => ({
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
    ...linkFields,
  })
  .strict();
export type TaskInput = z.input<typeof taskCreate>;
export type TaskPatch = Partial<Omit<TaskInput, 'contactId' | 'companyId' | 'dealId'>>;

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
  const row = ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  if (row === undefined) throw notFound('Task', id);
  return taskFromRow(row);
}

export function createTask(ctx: Ctx, input: TaskInput): Task {
  const v = parseInput(taskCreate, input, 'task');
  if (v.repeat != null && v.dueAt == null) throw needsDue();
  const links = checkLinks(ctx, v);
  if (v.projectId != null) getProject(ctx, v.projectId);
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
    project_id: v.projectId ?? null,
    created_at: at,
    updated_at: at,
    completed_at: null,
  };
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO tasks (id, title, details, status, priority, due_at, remind_at, reminded_at,
           repeat, repeated_to, contact_id, company_id, deal_id, project_id, created_at, updated_at, completed_at)
         VALUES (@id, @title, @details, @status, @priority, @due_at, @remind_at, @reminded_at,
           @repeat, @repeated_to, @contact_id, @company_id, @deal_id, @project_id, @created_at, @updated_at, @completed_at)`,
      )
      .run(row);
    recordOn(ctx, links, 'task.created', { taskId: row.id, title: row.title, dueAt: row.due_at });
  })();
  return taskFromRow(row);
}

const taskPatch = taskCreate.omit({ contactId: true, companyId: true, dealId: true }).partial();

export function updateTask(ctx: Ctx, id: string, patch: TaskPatch): Task {
  const current = getTask(ctx, id);
  const v = parseInput(taskPatch, patch, 'task');
  const remindAt = v.remindAt === undefined ? current.remindAt : v.remindAt;
  const dueAt = v.dueAt === undefined ? current.dueAt : v.dueAt;
  const repeat = v.repeat === undefined ? current.repeat : v.repeat;
  if (repeat !== null && dueAt === null) throw needsDue();
  if (v.projectId != null) getProject(ctx, v.projectId);
  ctx.db
    .prepare(
      `UPDATE tasks SET title = ?, details = ?, priority = ?, due_at = ?, remind_at = ?,
         reminded_at = ?, repeat = ?, project_id = ?, updated_at = ? WHERE id = ?`,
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
      timestamp(ctx),
      id,
    );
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

/** Makes the next one of a repeating task, due after now, once per task. */
function repeatTask(ctx: Ctx, row: TaskRow): void {
  if (row.repeat === null || row.due_at === null || row.repeated_to !== null) return;
  const now = ctx.now().getTime();
  let due = later(row.due_at, row.repeat);
  for (let i = 0; i < 1000 && due.getTime() <= now; i++) due = later(due.toISOString(), row.repeat);
  const shift = due.getTime() - new Date(row.due_at).getTime();
  const next = createTask(ctx, {
    title: row.title,
    details: row.details,
    priority: row.priority,
    dueAt: due.toISOString(),
    remindAt:
      row.remind_at === null
        ? null
        : new Date(new Date(row.remind_at).getTime() + shift).toISOString(),
    repeat: row.repeat,
    contactId: row.contact_id,
    companyId: row.company_id,
    dealId: row.deal_id,
    projectId: row.project_id,
  });
  ctx.db.prepare('UPDATE tasks SET repeated_to = ? WHERE id = ?').run(next.id, row.id);
}

export function setTaskDone(ctx: Ctx, id: string, done: boolean): Task {
  const task = getTask(ctx, id);
  if ((task.status === 'done') === done) return task;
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
      `SELECT * FROM tasks ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ${sortKey}, id LIMIT ?`,
    )
    .all(...params, limit + 1) as TaskRow[];
  return toPage(rows, limit, taskFromRow);
}

/**
 * Open tasks whose reminder time has come and that haven't been reminded yet. Each is
 * marked reminded and gets a "task.reminder" event, so it is returned only once.
 */
export function takeDueReminders(ctx: Ctx): Task[] {
  const now = timestamp(ctx);
  return ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare(
        `SELECT * FROM tasks WHERE status = 'open' AND reminded_at IS NULL
           AND remind_at IS NOT NULL AND remind_at <= ? ORDER BY remind_at, id`,
      )
      .all(now) as TaskRow[];
    const mark = ctx.db.prepare('UPDATE tasks SET reminded_at = ? WHERE id = ?');
    for (const r of rows) {
      mark.run(now, r.id);
      recordOn(ctx, taskFromRow(r), 'task.reminder', { taskId: r.id, title: r.title });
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

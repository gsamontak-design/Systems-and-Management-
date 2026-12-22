import { z } from 'zod';
import { SamError } from '../errors.js';
import { businessToday } from '../revenue/documents.js';
import { listTasks, recordOn, type Task } from './activities.js';
import { getCompany } from './companies.js';
import { getContact } from './contacts.js';
import { timestamp, type Ctx } from './context.js';
import { getDeal } from './deals.js';
import { checkOwner } from './owners.js';
import { getPipeline } from './pipelines.js';
import { given, notFound, parseInput } from './validation.js';

/** Projects: a job for a customer (or for the business itself), made of tasks. */
export const PROJECT_STATUSES = ['planned', 'active', 'on_hold', 'done'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export interface Project {
  id: string;
  name: string;
  details: string | null;
  status: ProjectStatus;
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  dealId: string | null;
  dealName: string | null;
  ownerId: string | null;
  startsOn: string | null;
  dueOn: string | null;
  /** Past its due date (where the business is) and not done. */
  late: boolean;
  doneTasks: number;
  totalTasks: number;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
}

interface ProjectRow {
  id: string;
  name: string;
  details: string | null;
  status: ProjectStatus;
  contact_id: string | null;
  contact_name: string | null;
  company_id: string | null;
  company_name: string | null;
  deal_id: string | null;
  deal_name: string | null;
  owner_id: string | null;
  starts_on: string | null;
  due_on: string | null;
  done_tasks: number;
  total_tasks: number;
  created_at: string;
  updated_at: string;
  done_at: string | null;
}

const fromRow = (r: ProjectRow, today: string): Project => ({
  id: r.id,
  name: r.name,
  details: r.details,
  status: r.status,
  contactId: r.contact_id,
  contactName: r.contact_name,
  companyId: r.company_id,
  companyName: r.company_name,
  dealId: r.deal_id,
  dealName: r.deal_name,
  ownerId: r.owner_id,
  startsOn: r.starts_on,
  dueOn: r.due_on,
  late: r.status !== 'done' && r.due_on !== null && r.due_on < today,
  doneTasks: r.done_tasks,
  totalTasks: r.total_tasks,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  doneAt: r.done_at,
});

const SELECT = `SELECT p.*, co.name AS company_name, d.name AS deal_name,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name,
    (SELECT count(*) FROM tasks t WHERE t.project_id = p.id) AS total_tasks,
    (SELECT count(*) FROM tasks t WHERE t.project_id = p.id AND t.status = 'done') AS done_tasks
  FROM projects p LEFT JOIN companies co ON co.id = p.company_id
  LEFT JOIN contacts c ON c.id = p.contact_id LEFT JOIN deals d ON d.id = p.deal_id`;

const day = z.iso.date();
const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    details: z.string().trim().max(5000).nullable(),
    status: z.enum(PROJECT_STATUSES),
    contactId: z.string().min(1).nullable(),
    companyId: z.string().min(1).nullable(),
    dealId: z.string().min(1).nullable(),
    ownerId: z.string().min(1).nullable(),
    startsOn: day.nullable(),
    dueOn: day.nullable(),
  })
  .partial()
  .strict();
const createSchema = updateSchema.required({ name: true });
export type UpdateProjectInput = z.input<typeof updateSchema>;
export type CreateProjectInput = z.input<typeof createSchema>;

/** One project with its progress; its tasks come from `projectTasks`. */
export function getProject(ctx: Ctx, id: string): Project {
  const row = ctx.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as ProjectRow | undefined;
  if (row === undefined) throw notFound('Project', id);
  return fromRow(row, businessToday(ctx));
}

export function projectTasks(ctx: Ctx, id: string): Task[] {
  getProject(ctx, id);
  return listTasks(ctx, { projectId: id, limit: 500 }).items;
}

function check(
  ctx: Ctx,
  v: UpdateProjectInput,
  startsOn: string | null,
  dueOn: string | null,
): void {
  if (v.contactId != null) getContact(ctx, v.contactId);
  if (v.companyId != null) getCompany(ctx, v.companyId);
  if (v.dealId != null) getDeal(ctx, v.dealId);
  if (startsOn !== null && dueOn !== null && dueOn < startsOn) {
    throw new SamError('VALIDATION', 'A project can not be due before it starts');
  }
}

export function createProject(ctx: Ctx, input: CreateProjectInput): Project {
  const v = parseInput(createSchema, input, 'project');
  check(ctx, v, v.startsOn ?? null, v.dueOn ?? null);
  checkOwner(ctx, v.ownerId);
  // With only a person given, the project is for their company too.
  const companyId =
    v.companyId ?? (v.contactId == null ? null : getContact(ctx, v.contactId).companyId);
  const status = v.status ?? 'active';
  const id = ctx.newId();
  const at = timestamp(ctx);
  return ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO projects (id, name, details, status, contact_id, company_id, deal_id, owner_id,
           starts_on, due_on, created_at, updated_at, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        v.name,
        v.details ?? null,
        status,
        v.contactId ?? null,
        companyId,
        v.dealId ?? null,
        v.ownerId ?? null,
        v.startsOn ?? null,
        v.dueOn ?? null,
        at,
        at,
        status === 'done' ? at : null,
      );
    const p = getProject(ctx, id);
    recordOn(ctx, p, 'project.created', { projectId: id, name: p.name });
    if (status === 'done') recordOn(ctx, p, 'project.done', { projectId: id, name: p.name });
    return p;
  })();
}

/** Starts a project for a won deal, with the deal's name, customer and (if still here) owner. */
export function projectFromDeal(ctx: Ctx, dealId: string): Project {
  const deal = getDeal(ctx, dealId);
  const stage = getPipeline(ctx, deal.pipelineId).stages.find((s) => s.id === deal.stageId);
  if (stage?.outcome !== 'won') {
    throw new SamError('CONFLICT', 'Only a won deal can become a project');
  }
  const owner = ctx.db
    .prepare('SELECT id FROM users WHERE id = ? AND disabled_at IS NULL')
    .get(deal.ownerId) as { id: string } | undefined;
  return createProject(ctx, {
    name: deal.name,
    dealId,
    contactId: deal.contactId,
    companyId: deal.companyId,
    ownerId: owner?.id ?? null,
  });
}

export function updateProject(ctx: Ctx, id: string, patch: UpdateProjectInput): Project {
  const v = parseInput(updateSchema, patch, 'project change');
  const before = getProject(ctx, id);
  const next = { ...before, ...given(v) };
  check(ctx, v, next.startsOn, next.dueOn);
  // An owner who has since left may stay on; only a new owner is checked.
  if (next.ownerId !== before.ownerId) checkOwner(ctx, next.ownerId);
  const at = timestamp(ctx);
  return ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE projects SET name = ?, details = ?, status = ?, contact_id = ?, company_id = ?, deal_id = ?,
           owner_id = ?, starts_on = ?, due_on = ?, updated_at = ?, done_at = ? WHERE id = ?`,
      )
      .run(
        next.name,
        next.details,
        next.status,
        next.contactId,
        next.companyId,
        next.dealId,
        next.ownerId,
        next.startsOn,
        next.dueOn,
        at,
        next.status === 'done' ? (before.doneAt ?? at) : null,
        id,
      );
    const after = getProject(ctx, id);
    if (after.status === 'done' && before.status !== 'done') {
      recordOn(ctx, after, 'project.done', { projectId: id, name: after.name });
    }
    return after;
  })();
}

/** Deletes the project; its tasks stay, no longer in a project. */
export function deleteProject(ctx: Ctx, id: string): void {
  getProject(ctx, id);
  ctx.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

const listSchema = z
  .object({
    status: z.enum(PROJECT_STATUSES).optional(),
    contactId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
  })
  .strict();

/** Projects, soonest due first and finished ones last (at most 500). */
export function listProjects(ctx: Ctx, query: z.input<typeof listSchema> = {}): Project[] {
  const q = parseInput(listSchema, query, 'project list');
  const where: string[] = [];
  const params: string[] = [];
  for (const [column, value] of [
    ['status', q.status],
    ['contact_id', q.contactId],
    ['company_id', q.companyId],
    ['deal_id', q.dealId],
  ] as const) {
    if (value === undefined) continue;
    where.push(`p.${column} = ?`);
    params.push(value);
  }
  const today = businessToday(ctx);
  return (
    ctx.db
      .prepare(
        `${SELECT} ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`}
         ORDER BY p.status = 'done', coalesce(p.due_on, '9999'), p.id LIMIT 500`,
      )
      .all(...params) as ProjectRow[]
  ).map((r) => fromRow(r, today));
}

/** What the public API's description is made from. */
export const projectSchemas = { create: createSchema, update: updateSchema, list: listSchema };

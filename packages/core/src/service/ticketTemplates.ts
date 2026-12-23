import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { addDays, businessToday } from '../revenue/documents.js';
import { periodDate } from '../revenue/recurring.js';
import { adaptTicketPlan, listPlanRules, MAX_STEPS } from './ticketPlans.js';
import {
  createTicket,
  findTicketBySource,
  getTicket,
  TICKET_PRIORITIES,
  type CreateTicketInput,
  type Ticket,
  type TicketPriority,
} from './tickets.js';

/**
 * Ready-made tickets: templates with a checklist, checklists on any ticket, and tickets that
 * open themselves on a schedule.
 */
export interface TicketTemplate {
  id: string;
  name: string;
  subject: string;
  /** The ticket's first message. */
  body: string | null;
  priority: TicketPriority;
  assignee: string | null;
  tags: string[];
  /** The checklist each ticket starts with. */
  steps: string[];
  createdAt: string;
  updatedAt: string;
}

interface TemplateRow {
  id: string;
  name: string;
  subject: string;
  body: string | null;
  priority: TicketPriority;
  assignee: string | null;
  tags: string;
  steps: string;
  created_at: string;
  updated_at: string;
}

const templateFromRow = (r: TemplateRow): TicketTemplate => ({
  id: r.id,
  name: r.name,
  subject: r.subject,
  body: r.body,
  priority: r.priority,
  assignee: r.assignee,
  tags: JSON.parse(r.tags) as string[],
  steps: JSON.parse(r.steps) as string[],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const stepText = z.string().trim().min(1).max(300);
const templateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    subject: z.string().trim().min(1).max(300),
    body: z.string().trim().min(1).max(50_000).nullish(),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    assignee: z.string().trim().min(1).max(200).nullish(),
    tags: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    steps: z.array(stepText).max(MAX_STEPS).optional(),
  })
  .strict();
export type TicketTemplateInput = z.input<typeof templateSchema>;

export function getTicketTemplate(ctx: Ctx, id: string): TicketTemplate {
  const row = ctx.db.prepare('SELECT * FROM ticket_templates WHERE id = ?').get(id) as
    TemplateRow | undefined;
  if (row === undefined) throw notFound('Ticket template', id);
  return templateFromRow(row);
}

export function listTicketTemplates(ctx: Ctx): TicketTemplate[] {
  return (
    ctx.db
      .prepare('SELECT * FROM ticket_templates ORDER BY name COLLATE NOCASE, id')
      .all() as TemplateRow[]
  ).map(templateFromRow);
}

function checkName(ctx: Ctx, name: string, exceptId: string): void {
  const taken = ctx.db
    .prepare('SELECT 1 FROM ticket_templates WHERE name = ? AND id != ?')
    .get(name, exceptId);
  if (taken !== undefined) {
    throw new SamError('CONFLICT', `There is already a ticket template called "${name}"`);
  }
}

export function createTicketTemplate(ctx: Ctx, input: TicketTemplateInput): TicketTemplate {
  const v = parseInput(templateSchema, input, 'ticket template');
  checkName(ctx, v.name, '');
  const id = ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO ticket_templates (id, name, subject, body, priority, assignee, tags, steps, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.name,
      v.subject,
      v.body ?? null,
      v.priority ?? 'normal',
      v.assignee ?? null,
      JSON.stringify(v.tags ?? []),
      JSON.stringify(v.steps ?? []),
      at,
      at,
    );
  return getTicketTemplate(ctx, id);
}

/** Changes a template. Tickets already made from it stay as they are. */
export function updateTicketTemplate(
  ctx: Ctx,
  id: string,
  patch: Partial<TicketTemplateInput>,
): TicketTemplate {
  const v = parseInput(templateSchema.partial(), patch, 'ticket template');
  const next = { ...getTicketTemplate(ctx, id), ...given(v) };
  checkName(ctx, next.name, id);
  ctx.db
    .prepare(
      `UPDATE ticket_templates SET name = ?, subject = ?, body = ?, priority = ?, assignee = ?, tags = ?,
         steps = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      next.name,
      next.subject,
      next.body,
      next.priority,
      next.assignee,
      JSON.stringify(next.tags),
      JSON.stringify(next.steps),
      timestamp(ctx),
      id,
    );
  return getTicketTemplate(ctx, id);
}

/** Deletes the template and its repeating tickets; tickets already opened stay. */
export function deleteTicketTemplate(ctx: Ctx, id: string): void {
  getTicketTemplate(ctx, id);
  ctx.db.prepare('DELETE FROM ticket_templates WHERE id = ?').run(id);
}

/** Opens a ticket from a template, with its checklist. Anything in `input` wins over the template. */
export function ticketFromTemplate(
  ctx: Ctx,
  templateId: string,
  input: Partial<CreateTicketInput> = {},
): Ticket {
  const t = getTicketTemplate(ctx, templateId);
  return ctx.db.transaction(() => {
    const ticket = createTicket(ctx, {
      subject: t.subject,
      priority: t.priority,
      tags: t.tags,
      ...(t.body === null ? {} : { body: t.body }),
      ...(t.assignee === null ? {} : { assignee: t.assignee }),
      ...input,
    });
    // A plan rule may have added one of them already.
    const there = new Set(ticketSteps(ctx, ticket.id).map((s) => s.text.toLowerCase()));
    for (const text of t.steps) {
      if (!there.has(text.toLowerCase())) addTicketStep(ctx, ticket.id, text);
    }
    return ticket;
  })();
}

// ---- Checklists -------------------------------------------------------------------------

export interface TicketStep {
  id: string;
  ticketId: string;
  text: string;
  doneAt: string | null;
  /** The team member who ticked it. */
  doneBy: string | null;
  /** The plan rule that added it (see ticketPlans.ts); null when a person or template did. */
  because: string | null;
}

interface StepRow {
  id: string;
  ticket_id: string;
  text: string;
  done_at: string | null;
  done_by: string | null;
  rule_id: string | null;
}

const stepFromRow = (ctx: Ctx, r: StepRow): TicketStep => ({
  id: r.id,
  ticketId: r.ticket_id,
  text: r.text,
  doneAt: r.done_at,
  doneBy: r.done_by,
  because:
    r.rule_id === null ? null : (listPlanRules(ctx).find((x) => x.id === r.rule_id)?.name ?? null),
});

function getTicketStep(ctx: Ctx, id: string): TicketStep {
  const row = ctx.db.prepare('SELECT * FROM ticket_steps WHERE id = ?').get(id) as
    StepRow | undefined;
  if (row === undefined) throw notFound('Step', id);
  return stepFromRow(ctx, row);
}

export function ticketSteps(ctx: Ctx, ticketId: string): TicketStep[] {
  return (
    ctx.db
      .prepare('SELECT * FROM ticket_steps WHERE ticket_id = ? ORDER BY position, id')
      .all(ticketId) as StepRow[]
  ).map((r) => stepFromRow(ctx, r));
}

export function addTicketStep(ctx: Ctx, ticketId: string, text: string): TicketStep {
  const clean = parseInput(stepText, text, 'step');
  getTicket(ctx, ticketId);
  const { n, last } = ctx.db
    .prepare(
      'SELECT count(*) AS n, coalesce(max(position), 0) AS last FROM ticket_steps WHERE ticket_id = ?',
    )
    .get(ticketId) as { n: number; last: number };
  if (n >= MAX_STEPS) {
    throw new SamError('CONFLICT', `A ticket can have at most ${String(MAX_STEPS)} steps`);
  }
  const id = ctx.newId();
  ctx.db
    .prepare('INSERT INTO ticket_steps (id, ticket_id, text, position) VALUES (?, ?, ?, ?)')
    .run(id, ticketId, clean, last + 1);
  return getTicketStep(ctx, id);
}

/** Ticks a step (`by` is who did it) or unticks it. Ticking twice keeps the first name. */
export function setTicketStepDone(ctx: Ctx, id: string, done: boolean, by: string): TicketStep {
  const step = getTicketStep(ctx, id);
  if ((step.doneAt !== null) === done) return step;
  ctx.db
    .prepare('UPDATE ticket_steps SET done_at = ?, done_by = ? WHERE id = ?')
    .run(done ? timestamp(ctx) : null, done ? by : null, id);
  adaptTicketPlan(ctx, step.ticketId);
  return getTicketStep(ctx, id);
}

export function removeTicketStep(ctx: Ctx, id: string): void {
  getTicketStep(ctx, id);
  ctx.db.prepare('DELETE FROM ticket_steps WHERE id = ?').run(id);
}

// ---- Repeating tickets ------------------------------------------------------------------

export const TICKET_REPEATS = ['week', 'month', 'quarter', 'year'] as const;
export type TicketRepeat = (typeof TICKET_REPEATS)[number];

export interface RecurringTicket {
  id: string;
  templateId: string;
  templateName: string;
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  every: TicketRepeat;
  /** The next date it opens on, where the business is. */
  nextOn: string;
  paused: boolean;
  createdAt: string;
}

interface RecurringRow {
  id: string;
  template_id: string;
  template_name: string;
  contact_id: string | null;
  contact_name: string | null;
  company_id: string | null;
  company_name: string | null;
  every: TicketRepeat;
  anchor_day: number;
  next_on: string;
  paused: number;
  created_at: string;
}

const recurringFromRow = (r: RecurringRow): RecurringTicket => ({
  id: r.id,
  templateId: r.template_id,
  templateName: r.template_name,
  contactId: r.contact_id,
  contactName: r.contact_name,
  companyId: r.company_id,
  companyName: r.company_name,
  every: r.every,
  nextOn: r.next_on,
  paused: r.paused === 1,
  createdAt: r.created_at,
});

const RECURRING = `SELECT r.*, t.name AS template_name, co.name AS company_name,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name
  FROM recurring_tickets r JOIN ticket_templates t ON t.id = r.template_id
  LEFT JOIN contacts c ON c.id = r.contact_id LEFT JOIN companies co ON co.id = r.company_id`;

const recurringSchema = z
  .object({
    templateId: z.string().min(1),
    contactId: z.string().min(1).nullish(),
    companyId: z.string().min(1).nullish(),
    every: z.enum(TICKET_REPEATS),
    /** The first date it opens on; later dates keep its day of the month. */
    nextOn: z.iso.date(),
  })
  .strict();
export type RecurringTicketInput = z.input<typeof recurringSchema>;

/** The first repeat on or after `from`. Month ends come back: 31 Jan, 28 Feb, 31 Mar. */
export function nextTicketDate(
  nextOn: string,
  every: TicketRepeat,
  anchorDay: number,
  from: string,
): string {
  const months = every === 'month' ? 1 : every === 'quarter' ? 3 : 12;
  const anchor = String(anchorDay).padStart(2, '0');
  let date = nextOn;
  while (date < from) {
    date =
      every === 'week'
        ? addDays(date, 7)
        : periodDate(date.slice(0, 8) + anchor, 'month', months, 1);
  }
  return date;
}

function recurringRow(ctx: Ctx, id: string): RecurringRow {
  const row = ctx.db.prepare(`${RECURRING} WHERE r.id = ?`).get(id) as RecurringRow | undefined;
  if (row === undefined) throw notFound('Repeating ticket', id);
  return row;
}

export function listRecurringTickets(ctx: Ctx): RecurringTicket[] {
  return (
    ctx.db.prepare(`${RECURRING} ORDER BY r.paused, r.next_on, r.id`).all() as RecurringRow[]
  ).map(recurringFromRow);
}

export function createRecurringTicket(ctx: Ctx, input: RecurringTicketInput): RecurringTicket {
  const v = parseInput(recurringSchema, input, 'repeating ticket');
  getTicketTemplate(ctx, v.templateId);
  if (v.contactId != null) getContact(ctx, v.contactId);
  if (v.companyId != null) getCompany(ctx, v.companyId);
  if (v.nextOn < businessToday(ctx)) {
    throw new SamError('VALIDATION', 'The first date is in the past');
  }
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO recurring_tickets (id, template_id, contact_id, company_id, every, anchor_day, next_on, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.templateId,
      v.contactId ?? null,
      v.companyId ?? null,
      v.every,
      Number(v.nextOn.slice(8)),
      v.nextOn,
      timestamp(ctx),
    );
  return recurringFromRow(recurringRow(ctx, id));
}

/** Pauses or carries on. Dates missed while paused are skipped, not opened late. */
export function setRecurringTicketPaused(ctx: Ctx, id: string, paused: boolean): RecurringTicket {
  const r = recurringRow(ctx, id);
  const nextOn =
    r.paused === 1 && !paused
      ? nextTicketDate(r.next_on, r.every, r.anchor_day, businessToday(ctx))
      : r.next_on;
  ctx.db
    .prepare('UPDATE recurring_tickets SET paused = ?, next_on = ? WHERE id = ?')
    .run(paused ? 1 : 0, nextOn, id);
  return recurringFromRow(recurringRow(ctx, id));
}

/** Stops the schedule; tickets it already opened stay. */
export function deleteRecurringTicket(ctx: Ctx, id: string): void {
  recurringRow(ctx, id);
  ctx.db.prepare('DELETE FROM recurring_tickets WHERE id = ?').run(id);
}

/**
 * Opens the repeating tickets that are due (run it often). Each date opens at most one
 * ticket, even if this runs twice; after SAM was closed for a while, one ticket catches up.
 */
export function openRecurringTickets(ctx: Ctx): Ticket[] {
  const today = businessToday(ctx);
  const due = ctx.db
    .prepare(`${RECURRING} WHERE r.paused = 0 AND r.next_on <= ? ORDER BY r.next_on, r.id`)
    .all(today) as RecurringRow[];
  const opened: Ticket[] = [];
  for (const r of due) {
    ctx.db.transaction(() => {
      const sourceRef = `repeat:${r.id}:${r.next_on}`;
      if (findTicketBySource(ctx, sourceRef) === null) {
        opened.push(
          ticketFromTemplate(ctx, r.template_id, {
            sourceRef,
            bodyFrom: 'team',
            ...(r.contact_id === null ? {} : { contactId: r.contact_id }),
            ...(r.company_id === null ? {} : { companyId: r.company_id }),
          }),
        );
      }
      ctx.db
        .prepare('UPDATE recurring_tickets SET next_on = ? WHERE id = ?')
        .run(nextTicketDate(r.next_on, r.every, r.anchor_day, addDays(today, 1)), r.id);
    })();
  }
  return opened;
}

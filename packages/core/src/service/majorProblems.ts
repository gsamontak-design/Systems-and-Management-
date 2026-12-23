import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { getUser } from '../team/users.js';
import { addStatusUpdate, getStatusIncident, openStatusIncident } from './statusPage.js';
import { getTicket, replyToTicket } from './tickets.js';

/**
 * A major problem: the main ticket of something serious, with one person in the lead, updates
 * in one place (the team's on the ticket, the public's on the status page when wanted), and a
 * look back once it is over. The customers' reports are its linked tickets (ticketLinks.ts).
 */
export interface MajorProblem {
  id: string;
  ticketId: string;
  number: number;
  subject: string;
  leadId: string | null;
  leadName: string | null;
  /** Its public part on the status page. */
  incidentId: string | null;
  startedAt: string;
  endedAt: string | null;
  /** The look back: why it happened, what went well, what to change. */
  cause: string | null;
  wentWell: string | null;
  changeNext: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  /** How many customers' tickets are linked to it. */
  reports: number;
}

const SELECT = `SELECT m.id, m.ticket_id AS ticketId, t.number, t.subject, m.lead_id AS leadId,
    u.name AS leadName, m.incident_id AS incidentId, m.started_at AS startedAt,
    m.ended_at AS endedAt, m.cause, m.went_well AS wentWell, m.change_next AS changeNext,
    m.reviewed_at AS reviewedAt, m.reviewed_by AS reviewedBy,
    (SELECT count(*) FROM tickets r WHERE r.problem_id = t.id) AS reports
  FROM major_problems m JOIN tickets t ON t.id = m.ticket_id LEFT JOIN users u ON u.id = m.lead_id`;

export const majorProblemOf = (ctx: Ctx, ticketId: string): MajorProblem | null =>
  (ctx.db.prepare(`${SELECT} WHERE m.ticket_id = ?`).get(ticketId) as MajorProblem | undefined) ??
  null;

/** Going on now first, then those still to look back on, then the rest; newest first. */
export const listMajorProblems = (ctx: Ctx): MajorProblem[] =>
  ctx.db
    .prepare(
      `${SELECT} ORDER BY m.ended_at IS NOT NULL, m.reviewed_at IS NOT NULL, m.started_at DESC LIMIT 100`,
    )
    .all() as MajorProblem[];

function major(ctx: Ctx, ticketId: string): MajorProblem {
  getTicket(ctx, ticketId);
  const m = majorProblemOf(ctx, ticketId);
  if (m === null) throw notFound('Major problem', ticketId);
  return m;
}

const note = (ctx: Ctx, ticketId: string, body: string, author: string) =>
  replyToTicket(ctx, ticketId, { body, author, internal: true });

export function startMajorProblem(
  ctx: Ctx,
  ticketId: string,
  leadId: string,
  by: string,
): MajorProblem {
  const t = getTicket(ctx, ticketId);
  if (t.problemId !== null) {
    throw new SamError('CONFLICT', 'This ticket is a report of another one. Use the main ticket.');
  }
  if (t.mergedInto !== null) throw new SamError('CONFLICT', 'This ticket was merged into another');
  if (majorProblemOf(ctx, ticketId) !== null) {
    throw new SamError('CONFLICT', 'This is a major problem already');
  }
  const lead = getUser(ctx, leadId);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO major_problems (id, ticket_id, lead_id, started_at) VALUES (?, ?, ?, ?)',
      )
      .run(ctx.newId(), t.id, lead.id, timestamp(ctx));
    note(ctx, t.id, `Major problem. ${lead.name} is in the lead.`, by);
  })();
  return major(ctx, t.id);
}

export function setMajorLead(ctx: Ctx, ticketId: string, leadId: string, by: string): MajorProblem {
  const m = major(ctx, ticketId);
  const lead = getUser(ctx, leadId);
  if (m.endedAt !== null) throw new SamError('CONFLICT', 'This problem is over');
  if (m.leadId === lead.id) return m;
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE major_problems SET lead_id = ? WHERE id = ?').run(lead.id, m.id);
    note(ctx, ticketId, `${lead.name} is in the lead now.`, by);
  })();
  return major(ctx, ticketId);
}

const updateSchema = z
  .object({
    message: z.string().trim().min(1).max(2000),
    /** Also on the public status page, in exactly these words. */
    onStatusPage: z.boolean().optional(),
    /** What the public page calls the problem; needed for its first public update. */
    publicTitle: z.string().trim().min(1).max(200).optional(),
    over: z.boolean().optional(),
  })
  .strict();

/** Adds an update; "over" ends the problem, also on the status page when it is there. */
export function updateMajorProblem(
  ctx: Ctx,
  ticketId: string,
  input: z.input<typeof updateSchema>,
  by: string,
): MajorProblem {
  const v = parseInput(updateSchema, input, 'update');
  const m = major(ctx, ticketId);
  if (m.endedAt !== null) throw new SamError('CONFLICT', 'This problem is over');
  const open =
    m.incidentId !== null && getStatusIncident(ctx, m.incidentId).resolvedAt === null
      ? m.incidentId
      : null;
  if (v.over === true && open !== null && v.onStatusPage !== true) {
    throw new SamError(
      'CONFLICT',
      'This problem is on your status page. Say there too that it is over.',
    );
  }
  ctx.db.transaction(() => {
    note(ctx, ticketId, `${v.over === true ? 'Over' : 'Update'}: ${v.message}`, by);
    if (v.onStatusPage === true) {
      let incident = open;
      if (incident === null) {
        if (v.publicTitle === undefined) {
          throw new SamError('VALIDATION', 'Say what to call it on the status page');
        }
        incident = openStatusIncident(ctx, { title: v.publicTitle, message: v.message }).id;
        ctx.db
          .prepare('UPDATE major_problems SET incident_id = ? WHERE id = ?')
          .run(incident, m.id);
        if (v.over === true) {
          ctx.db
            .prepare('UPDATE status_incidents SET resolved_at = ? WHERE id = ?')
            .run(timestamp(ctx), incident);
        }
      } else {
        addStatusUpdate(ctx, incident, {
          message: v.message,
          ...(v.over === true ? { resolved: true } : {}),
        });
      }
    }
    if (v.over === true) {
      ctx.db
        .prepare('UPDATE major_problems SET ended_at = ? WHERE id = ?')
        .run(timestamp(ctx), m.id);
    }
  })();
  return major(ctx, ticketId);
}

const words = z.string().trim().min(1).max(5000);
const reviewSchema = z.object({ cause: words, wentWell: words, changeNext: words }).strict();

/** The look back, once it is over. It can be written again later. */
export function reviewMajorProblem(
  ctx: Ctx,
  ticketId: string,
  input: z.input<typeof reviewSchema>,
  by: string,
): MajorProblem {
  const v = parseInput(reviewSchema, input, 'review');
  const m = major(ctx, ticketId);
  if (m.endedAt === null) throw new SamError('CONFLICT', 'Look back once the problem is over');
  ctx.db
    .prepare(
      `UPDATE major_problems SET cause = ?, went_well = ?, change_next = ?, reviewed_at = ?,
         reviewed_by = ? WHERE id = ?`,
    )
    .run(v.cause, v.wentWell, v.changeNext, timestamp(ctx), by, m.id);
  return major(ctx, ticketId);
}

/** Started by mistake: it is an ordinary ticket again. Its notes stay. */
export function cancelMajorProblem(ctx: Ctx, ticketId: string): void {
  const m = major(ctx, ticketId);
  if (m.incidentId !== null) {
    throw new SamError('CONFLICT', 'It is on your status page already. Say that it is over.');
  }
  ctx.db.prepare('DELETE FROM major_problems WHERE id = ?').run(m.id);
}

import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { randomToken, sha256 } from '../security/secrets.js';

/**
 * A plan shared with the buyer of a deal: steps with a date and who does each. The buyer sees
 * it in their portal or by a private link, and ticks off their own steps; the deal's owner
 * hears about it. The buyer sees the plan's title and steps, nothing else of the deal.
 */
export interface PlanStep {
  id: string;
  title: string;
  dueOn: string | null;
  who: 'us' | 'buyer';
  doneAt: string | null;
  doneBy: string | null;
}

export interface DealPlan {
  dealId: string;
  title: string;
  /** Shown in the portal of the deal's contact. */
  inPortal: boolean;
  /** The private link while it is on; `url` is null until the relay is connected. */
  link: { url: string | null; expiresAt: string } | null;
  steps: PlanStep[];
}

interface PlanRow {
  deal_id: string;
  title: string;
  in_portal: number;
  token: string | null;
  token_hash: string | null;
  expires_at: string | null;
}

const TITLE = 'Our plan together';
const MAX_STEPS = 60;

const planRow = (ctx: Ctx, dealId: string) =>
  ctx.db.prepare('SELECT * FROM deal_plans WHERE deal_id = ?').get(dealId) as PlanRow | undefined;

const steps = (ctx: Ctx, dealId: string): PlanStep[] =>
  ctx.db
    .prepare(
      `SELECT id, title, due_on AS dueOn, who, done_at AS doneAt, done_by AS doneBy
       FROM deal_plan_steps WHERE deal_id = ? ORDER BY due_on IS NULL, due_on, created_at, id`,
    )
    .all(dealId) as PlanStep[];

export function getDealPlan(ctx: Ctx, dealId: string): DealPlan {
  const deal = getDeal(ctx, dealId);
  const row = planRow(ctx, deal.id);
  const conn = getRelayConnection(ctx);
  const on = row?.token != null && (row.expires_at ?? '') > timestamp(ctx);
  return {
    dealId: deal.id,
    title: row?.title ?? TITLE,
    inPortal: row?.in_portal === 1,
    link: on
      ? {
          url: conn === null ? null : `${relayPublicBaseUrl(conn)}/portal/${row.token ?? ''}`,
          expiresAt: row.expires_at ?? '',
        }
      : null,
    steps: steps(ctx, deal.id),
  };
}

function touch(ctx: Ctx, dealId: string): void {
  ctx.db
    .prepare(
      `INSERT INTO deal_plans (deal_id, title, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(deal_id) DO UPDATE SET updated_at = excluded.updated_at`,
    )
    .run(getDeal(ctx, dealId).id, TITLE, timestamp(ctx));
}

const stepInput = z
  .object({
    id: z.string().min(1).max(100).optional(),
    title: z.string().trim().min(1, 'say what has to be done').max(200),
    dueOn: z.iso.date().nullable().optional(),
    who: z.enum(['us', 'buyer']),
  })
  .strict();

/** Adds a step, or changes the one with this id. */
export function savePlanStep(ctx: Ctx, dealId: string, input: z.input<typeof stepInput>): DealPlan {
  const v = parseInput(stepInput, input, 'step');
  return ctx.db.transaction(() => {
    touch(ctx, dealId);
    const at = timestamp(ctx);
    if (v.id !== undefined) {
      stepOf(ctx, dealId, v.id);
      ctx.db
        .prepare(
          'UPDATE deal_plan_steps SET title = ?, due_on = ?, who = ?, updated_at = ? WHERE id = ?',
        )
        .run(v.title, v.dueOn ?? null, v.who, at, v.id);
    } else {
      if (steps(ctx, dealId).length >= MAX_STEPS) {
        throw new SamError('CONFLICT', `A plan has at most ${String(MAX_STEPS)} steps`);
      }
      ctx.db
        .prepare(
          `INSERT INTO deal_plan_steps (id, deal_id, title, due_on, who, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.newId(), dealId, v.title, v.dueOn ?? null, v.who, at, at);
    }
    return getDealPlan(ctx, dealId);
  })();
}

/** A step, only when it is in this deal's plan. */
function stepOf(ctx: Ctx, dealId: string, id: string): PlanStep {
  const step = steps(ctx, dealId).find((s) => s.id === id);
  if (step === undefined) throw notFound('Step', id);
  return step;
}

export function deletePlanStep(ctx: Ctx, dealId: string, id: string): DealPlan {
  stepOf(ctx, dealId, id);
  ctx.db.prepare('DELETE FROM deal_plan_steps WHERE id = ?').run(id);
  touch(ctx, dealId);
  return getDealPlan(ctx, dealId);
}

function mark(ctx: Ctx, step: PlanStep, done: boolean, by: string | null, at: string): void {
  ctx.db
    .prepare('UPDATE deal_plan_steps SET done_at = ?, done_by = ?, updated_at = ? WHERE id = ?')
    .run(done ? (step.doneAt ?? at) : null, done ? (step.doneBy ?? by) : null, at, step.id);
}

/** The team ticks any step off, or takes the tick back. */
export function tickPlanStep(
  ctx: Ctx,
  dealId: string,
  id: string,
  done: boolean,
  by: string | null,
): DealPlan {
  mark(ctx, stepOf(ctx, dealId, id), done, by, timestamp(ctx));
  touch(ctx, dealId);
  return getDealPlan(ctx, dealId);
}

const sharingInput = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    inPortal: z.boolean().optional(),
  })
  .strict();

/** What the buyer sees it is called, and whether it is in their portal. */
export function setPlanSharing(
  ctx: Ctx,
  dealId: string,
  input: z.input<typeof sharingInput>,
): DealPlan {
  const v = parseInput(sharingInput, input, 'plan');
  if (v.inPortal === true && getDeal(ctx, dealId).contactId === null) {
    throw new SamError('VALIDATION', 'Choose a contact for this deal first: the portal is theirs');
  }
  touch(ctx, dealId);
  ctx.db
    .prepare(
      'UPDATE deal_plans SET title = coalesce(?, title), in_portal = coalesce(?, in_portal) WHERE deal_id = ?',
    )
    .run(v.title ?? null, v.inPortal === undefined ? null : Number(v.inPortal), dealId);
  return getDealPlan(ctx, dealId);
}

/** Makes a new private link to the plan (an older one stops working). */
export function createPlanLink(ctx: Ctx, dealId: string, days = 90): DealPlan {
  const n = parseInput(z.number().int().min(1).max(365), days, 'link length');
  touch(ctx, dealId);
  const token = randomToken();
  ctx.db
    .prepare('UPDATE deal_plans SET token = ?, token_hash = ?, expires_at = ? WHERE deal_id = ?')
    .run(
      token,
      sha256(token),
      new Date(ctx.now().getTime() + n * 86_400_000).toISOString(),
      dealId,
    );
  return getDealPlan(ctx, dealId);
}

export function stopPlanLink(ctx: Ctx, dealId: string): DealPlan {
  ctx.db
    .prepare(
      'UPDATE deal_plans SET token = NULL, token_hash = NULL, expires_at = NULL WHERE deal_id = ?',
    )
    .run(getDeal(ctx, dealId).id);
  return getDealPlan(ctx, dealId);
}

/** A plan as the buyer sees it: no names from the team, nothing else of the deal. */
export interface PortalPlan {
  title: string;
  steps: { id: string; title: string; dueOn: string | null; who: 'us' | 'buyer'; done: boolean }[];
}

const forBuyer = (ctx: Ctx, row: PlanRow): PortalPlan => ({
  title: row.title,
  steps: steps(ctx, row.deal_id).map(({ id, title, dueOn, who, doneAt }) => ({
    id,
    title,
    dueOn,
    who,
    done: doneAt !== null,
  })),
});

const IN_PORTAL = `SELECT p.* FROM deal_plans p JOIN deals d ON d.id = p.deal_id
  WHERE d.contact_id = ? AND p.in_portal = 1 AND d.archived_at IS NULL ORDER BY p.updated_at DESC`;

/** The plans in a contact's portal: of deals that are theirs, and switched on. */
export const portalPlans = (ctx: Ctx, contactId: string): PortalPlan[] =>
  (ctx.db.prepare(IN_PORTAL).all(contactId) as PlanRow[])
    .map((r) => forBuyer(ctx, r))
    .filter((p) => p.steps.length > 0);

/** Every plan with a private link that is on, to publish. */
export function linkedPlans(ctx: Ctx): { token: string; expiresAt: string; plan: PortalPlan }[] {
  const rows = ctx.db
    .prepare(
      `SELECT p.* FROM deal_plans p JOIN deals d ON d.id = p.deal_id
       WHERE p.expires_at > ? AND d.archived_at IS NULL ORDER BY p.deal_id`,
    )
    .all(timestamp(ctx)) as PlanRow[];
  return rows.map((r) => ({
    token: r.token ?? '',
    expiresAt: r.expires_at ?? '',
    plan: forBuyer(ctx, r),
  }));
}

/**
 * The buyer ticked a step. `from` says how they got in: their own portal (only plans shown
 * there count) or a plan's private link (only that plan). They can only tick their own steps.
 */
export function tickFromBuyer(
  ctx: Ctx,
  from: { contactId: string } | { tokenHash: string },
  v: { step: string; done: boolean },
  options: { key: string; at?: Date },
): void {
  const plans = (
    'contactId' in from
      ? ctx.db.prepare(IN_PORTAL).all(from.contactId)
      : ctx.db
          .prepare(
            `SELECT p.* FROM deal_plans p JOIN deals d ON d.id = p.deal_id
             WHERE p.token_hash = ? AND p.expires_at > ? AND d.archived_at IS NULL`,
          )
          .all(from.tokenHash, timestamp(ctx))
  ) as PlanRow[];
  const row = plans.find((p) => steps(ctx, p.deal_id).some((s) => s.id === v.step));
  if (row === undefined) throw notFound('Step', v.step);
  const step = stepOf(ctx, row.deal_id, v.step);
  if (step.who !== 'buyer') {
    throw new SamError('UNAUTHORIZED', 'This step is for the team to tick off');
  }
  if ((step.doneAt !== null) === v.done) return;
  const deal = getDeal(ctx, row.deal_id);
  ctx.db.transaction(() => {
    mark(ctx, step, v.done, 'The buyer', (options.at ?? ctx.now()).toISOString());
    touch(ctx, deal.id);
    recordEvent(ctx, {
      type: 'plan.step',
      dealId: deal.id,
      ...(deal.contactId === null ? {} : { contactId: deal.contactId }),
      source: 'api',
      properties: { step: step.title, done: v.done, deal: deal.name, userId: deal.ownerId },
      idempotencyKey: `plan:${options.key}`,
    });
  })();
}

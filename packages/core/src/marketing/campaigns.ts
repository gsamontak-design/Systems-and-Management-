import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { getWorkflow } from '../workflows/store.js';
import { cleanTag } from './links.js';

/**
 * Marketing campaigns (like HubSpot campaigns and Salesforce campaigns): one name for the
 * links, landing page visits, sign-ups and emails of one push, with what it cost, so the
 * business sees who it reached, which deals it won and whether it paid for itself.
 *
 * A campaign is found in two ways: its tag is the utm_campaign of its tracking links (so
 * visits and form sign-ups that came through them count), and automations or email sends
 * can be added to it (so the people they emailed count).
 */
const day = z.iso.date();

const campaignSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** The utm_campaign its links use; made from the name if left out. */
    tag: z
      .string()
      .transform(cleanTag)
      .refine((v) => v !== '', 'The tag needs a letter or number')
      .optional(),
    /** What it cost, in cents of the business's currency. */
    costCents: z.number().int().min(0).max(1_000_000_000_00).optional(),
    startsOn: day.nullable().optional(),
    endsOn: day.nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();
export type CampaignInput = z.input<typeof campaignSchema>;
const patchSchema = campaignSchema.partial().strict();

export interface Campaign {
  id: string;
  name: string;
  tag: string;
  costCents: number;
  startsOn: string | null;
  endsOn: string | null;
  notes: string | null;
  workflowIds: string[];
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  tag: string;
  cost_cents: number;
  starts_on: string | null;
  ends_on: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

function fromRow(ctx: Ctx, r: Row): Campaign {
  const ids = ctx.db
    .prepare(
      'SELECT workflow_id FROM campaign_workflows WHERE campaign_id = ? ORDER BY workflow_id',
    )
    .all(r.id) as { workflow_id: string }[];
  return {
    id: r.id,
    name: r.name,
    tag: r.tag,
    costCents: r.cost_cents,
    startsOn: r.starts_on,
    endsOn: r.ends_on,
    notes: r.notes,
    workflowIds: ids.map((x) => x.workflow_id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getCampaign(ctx: Ctx, id: string): Campaign {
  const row = ctx.db.prepare('SELECT * FROM campaigns WHERE id = ? OR tag = ?').get(id, id) as
    Row | undefined;
  if (row === undefined) throw notFound('Campaign', id);
  return fromRow(ctx, row);
}

export function listCampaigns(ctx: Ctx): Campaign[] {
  const rows = ctx.db
    .prepare('SELECT * FROM campaigns ORDER BY coalesce(starts_on, created_at) DESC, id DESC')
    .all() as Row[];
  return rows.map((r) => fromRow(ctx, r));
}

function checkDates(startsOn: string | null | undefined, endsOn: string | null | undefined) {
  if (startsOn != null && endsOn != null && endsOn < startsOn) {
    throw new SamError('VALIDATION', 'The campaign ends before it starts');
  }
}

function clash(ctx: Ctx, name: string, tag: string, except = ''): void {
  const row = ctx.db
    .prepare('SELECT name, tag FROM campaigns WHERE (name = ? OR tag = ?) AND id <> ?')
    .get(name, tag, except) as { name: string; tag: string } | undefined;
  if (row !== undefined) {
    throw new SamError(
      'CONFLICT',
      row.name === name
        ? `There is already a campaign called "${name}"`
        : `The campaign "${row.name}" already uses the tag "${tag}"`,
    );
  }
}

export function createCampaign(ctx: Ctx, input: CampaignInput): Campaign {
  const v = parseInput(campaignSchema, input, 'campaign');
  const tag = v.tag ?? cleanTag(v.name);
  if (tag === '')
    throw new SamError('VALIDATION', 'Give the campaign a tag with letters or numbers');
  checkDates(v.startsOn, v.endsOn);
  clash(ctx, v.name, tag);
  const id = ctx.newId();
  const now = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO campaigns (id, name, tag, cost_cents, starts_on, ends_on, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      v.name,
      tag,
      v.costCents ?? 0,
      v.startsOn ?? null,
      v.endsOn ?? null,
      v.notes ?? null,
      now,
      now,
    );
  return getCampaign(ctx, id);
}

export function updateCampaign(ctx: Ctx, id: string, patch: Partial<CampaignInput>): Campaign {
  const old = getCampaign(ctx, id);
  const v = parseInput(patchSchema, patch, 'campaign');
  const next = {
    name: v.name ?? old.name,
    tag: v.tag ?? old.tag,
    costCents: v.costCents ?? old.costCents,
    startsOn: v.startsOn === undefined ? old.startsOn : v.startsOn,
    endsOn: v.endsOn === undefined ? old.endsOn : v.endsOn,
    notes: v.notes === undefined ? old.notes : v.notes,
  };
  checkDates(next.startsOn, next.endsOn);
  clash(ctx, next.name, next.tag, old.id);
  ctx.db
    .prepare(
      `UPDATE campaigns SET name = ?, tag = ?, cost_cents = ?, starts_on = ?, ends_on = ?, notes = ?,
       updated_at = ? WHERE id = ?`,
    )
    .run(
      next.name,
      next.tag,
      next.costCents,
      next.startsOn,
      next.endsOn,
      next.notes,
      timestamp(ctx),
      old.id,
    );
  return getCampaign(ctx, old.id);
}

export function deleteCampaign(ctx: Ctx, id: string): void {
  const c = getCampaign(ctx, id);
  ctx.db.prepare('DELETE FROM campaigns WHERE id = ?').run(c.id);
}

/** Adds an automation or email send to the campaign, or takes it out. */
export function setCampaignWorkflow(
  ctx: Ctx,
  campaignId: string,
  workflowId: string,
  inCampaign: boolean,
): Campaign {
  const c = getCampaign(ctx, campaignId);
  const wf = getWorkflow(ctx, workflowId);
  if (inCampaign) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO campaign_workflows (campaign_id, workflow_id) VALUES (?, ?)')
      .run(c.id, wf.id);
  } else {
    ctx.db
      .prepare('DELETE FROM campaign_workflows WHERE campaign_id = ? AND workflow_id = ?')
      .run(c.id, wf.id);
  }
  return getCampaign(ctx, c.id);
}

export interface CampaignResults {
  /** Tracking links with the campaign's tag. */
  links: number;
  /** Landing page visits that came through its links. */
  visits: number;
  /** Forms filled in by people who came through its links. */
  signUps: number;
  /** Emails its automations sent, and how many of those were opened and clicked. */
  emailsSent: number;
  opened: number;
  clicked: number;
  /** Different people it reached: by signing up, or by being in one of its automations. */
  people: number;
  /** Deals won with those people after the campaign reached them. */
  dealsWon: number;
  revenueCents: number;
  costCents: number;
  /** (revenue − cost) / cost, as a percent; null when it cost nothing. */
  roi: number | null;
  currency: string;
}

export function campaignResults(ctx: Ctx, id: string): CampaignResults {
  const c = getCampaign(ctx, id);
  const n = (sql: string, ...args: unknown[]) =>
    (ctx.db.prepare(sql).get(...args) as { n: number | null }).n ?? 0;
  const links = n('SELECT count(*) AS n FROM tracking_links WHERE campaign = ?', c.tag);
  const visits = n('SELECT sum(views) AS n FROM landing_page_views WHERE campaign = ?', c.tag);
  const signUps = n(
    `SELECT count(*) AS n FROM events WHERE type IN ('form.submitted', 'lead.received')
     AND json_extract(properties, '$.utm.campaign') = ?`,
    c.tag,
  );
  // Emails sent by its automations (their key is "wf:<enrollment>:<step>").
  const sent = `FROM messages m JOIN enrollments en
      ON m.idempotency_key LIKE 'wf:%'
     AND en.id = substr(m.idempotency_key, 4, instr(substr(m.idempotency_key, 4), ':') - 1)
    JOIN campaign_workflows cw ON cw.workflow_id = en.workflow_id AND cw.campaign_id = ?
    WHERE m.channel = 'email' AND m.status = 'sent'`;
  const emailsSent = n(`SELECT count(*) AS n ${sent}`, c.id);
  const reacted = (type: string) =>
    n(
      `SELECT count(*) AS n ${sent} AND EXISTS (SELECT 1 FROM events e WHERE e.type = ?
         AND json_extract(e.properties, '$.messageId') = +m.id)`,
      c.id,
      type,
    );
  // Each person and when the campaign first reached them.
  const touches = `WITH t AS (
      SELECT contact_id, occurred_at AS at FROM events
       WHERE type IN ('form.submitted', 'lead.received') AND contact_id IS NOT NULL
         AND json_extract(properties, '$.utm.campaign') = @tag
      UNION ALL
      SELECT en.contact_id, en.started_at FROM enrollments en
        JOIN campaign_workflows cw ON cw.workflow_id = en.workflow_id AND cw.campaign_id = @id
    ), first AS (SELECT contact_id, min(at) AS at FROM t GROUP BY contact_id)`;
  const people = (
    ctx.db.prepare(`${touches} SELECT count(*) AS n FROM first`).get({ tag: c.tag, id: c.id }) as {
      n: number;
    }
  ).n;
  const won = ctx.db
    .prepare(
      `${touches} SELECT count(*) AS n, coalesce(sum(d.amount_cents), 0) AS cents
       FROM deals d JOIN first f ON f.contact_id = d.contact_id
       JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE s.outcome = 'won' AND d.archived_at IS NULL AND coalesce(d.closed_at, d.updated_at) >= f.at`,
    )
    .get({ tag: c.tag, id: c.id }) as { n: number; cents: number };
  return {
    links,
    visits,
    signUps,
    emailsSent,
    opened: reacted('email.opened'),
    clicked: reacted('email.clicked'),
    people,
    dealsWon: won.n,
    revenueCents: won.cents,
    costCents: c.costCents,
    roi:
      c.costCents === 0 ? null : Math.round(((won.cents - c.costCents) / c.costCents) * 1000) / 10,
    currency: getSettings(ctx)?.defaultCurrency ?? 'USD',
  };
}

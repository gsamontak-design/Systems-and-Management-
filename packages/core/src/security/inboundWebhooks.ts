import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { EVENT_TYPE_PATTERN } from '../events/events.js';
import { hmacSha256, randomToken, safeEqual } from './secrets.js';

/**
 * An inbound webhook is a URL other services post to (a shop's "order placed", a booking
 * tool's "meeting booked"). Each one has its own secret; requests must be signed with it.
 */
export interface InboundWebhook {
  id: string;
  name: string;
  eventType: string;
  secret: string;
  createdAt: string;
  disabledAt: string | null;
}

interface HookRow {
  id: string;
  name: string;
  event_type: string;
  secret: string;
  created_at: string;
  disabled_at: string | null;
}

const fromRow = (r: HookRow): InboundWebhook => ({
  id: r.id,
  name: r.name,
  eventType: r.event_type,
  secret: r.secret,
  createdAt: r.created_at,
  disabledAt: r.disabled_at,
});

const hookInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    eventType: z.string().regex(EVENT_TYPE_PATTERN, 'must look like "shop.order_placed"'),
  })
  .strict();

export function createInboundWebhook(ctx: Ctx, input: z.input<typeof hookInput>): InboundWebhook {
  const v = parseInput(hookInput, input, 'webhook');
  const row: HookRow = {
    id: ctx.newId(),
    name: v.name,
    event_type: v.eventType,
    secret: randomToken(),
    created_at: timestamp(ctx),
    disabled_at: null,
  };
  ctx.db
    .prepare(
      `INSERT INTO inbound_webhooks (id, name, event_type, secret, created_at, disabled_at)
       VALUES (@id, @name, @event_type, @secret, @created_at, @disabled_at)`,
    )
    .run(row);
  return fromRow(row);
}

export function getInboundWebhook(ctx: Ctx, id: string): InboundWebhook {
  const row = ctx.db.prepare('SELECT * FROM inbound_webhooks WHERE id = ?').get(id) as
    HookRow | undefined;
  if (row === undefined) throw notFound('Webhook', id);
  return fromRow(row);
}

export function listInboundWebhooks(ctx: Ctx): InboundWebhook[] {
  return (
    ctx.db.prepare('SELECT * FROM inbound_webhooks ORDER BY created_at, id').all() as HookRow[]
  ).map(fromRow);
}

export function setInboundWebhookDisabled(ctx: Ctx, id: string, disabled: boolean): InboundWebhook {
  getInboundWebhook(ctx, id);
  ctx.db
    .prepare('UPDATE inbound_webhooks SET disabled_at = ? WHERE id = ?')
    .run(disabled ? timestamp(ctx) : null, id);
  return getInboundWebhook(ctx, id);
}

/** The value senders put in the `X-SAM-Signature` header: `sha256=` + HMAC of the raw body. */
export function signWebhookBody(secret: string, rawBody: string | Buffer): string {
  return `sha256=${hmacSha256(secret, rawBody)}`;
}

/** Checks the hook exists, is enabled, and the body was signed with its secret. */
export function verifyInboundWebhook(
  ctx: Ctx,
  id: string,
  rawBody: string | Buffer,
  signature: string | undefined,
): InboundWebhook {
  const row = ctx.db.prepare('SELECT * FROM inbound_webhooks WHERE id = ?').get(id) as
    HookRow | undefined;
  const fail = () => new SamError('UNAUTHORIZED', 'Unknown webhook or bad signature');
  if (row?.disabled_at !== null || signature === undefined) throw fail();
  if (!safeEqual(signature, signWebhookBody(row.secret, rawBody))) throw fail();
  return fromRow(row);
}

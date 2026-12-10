import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { getContact } from '../crm/contacts.js';
import { notFound, parseInput } from '../crm/validation.js';
import { hmacSha256, randomToken } from '../security/secrets.js';
import { eventMatches } from '../workflows/definition.js';
import { isPrivateAddress } from '../workflows/webRequest.js';
import { eventsAfter, recordEvent } from './events.js';

/**
 * Outgoing webhooks (like Stripe's or HubSpot's): SAM posts each matching event, as JSON, to
 * another app's https address, signed with the hook's secret (see docs/outgoing-webhooks.md).
 * Failed posts are tried again later; after 20 failures in a row the hook turns itself off
 * and the team is told. Only public internet addresses are called, never the local network.
 */
export interface OutgoingWebhook {
  id: string;
  name: string;
  url: string;
  /** Event patterns like "deal.won" or "contact.*". */
  events: string[];
  secret: string;
  failuresInRow: number;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
  disabledReason: string | null;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  eventId: string | null;
  eventType: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled';
  attempts: number;
  nextAttemptAt: string | null;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutgoingWebhookDeps {
  fetch?: typeof fetch;
  /** Looks up the IP addresses of a host name. */
  lookup?: (host: string) => Promise<string[]>;
}

interface HookRow {
  id: string;
  name: string;
  url: string;
  events: string;
  secret: string;
  failures_in_row: number;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
  disabled_reason: string | null;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event_id: string | null;
  event_type: string;
  status: WebhookDelivery['status'];
  attempts: number;
  next_attempt_at: string | null;
  response_status: number | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: HookRow): OutgoingWebhook => ({
  id: r.id,
  name: r.name,
  url: r.url,
  events: JSON.parse(r.events) as string[],
  secret: r.secret,
  failuresInRow: r.failures_in_row,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  disabledAt: r.disabled_at,
  disabledReason: r.disabled_reason,
});

const deliveryFromRow = (r: DeliveryRow): WebhookDelivery => ({
  id: r.id,
  webhookId: r.webhook_id,
  eventId: r.event_id,
  eventType: r.event_type,
  status: r.status,
  attempts: r.attempts,
  nextAttemptAt: r.next_attempt_at,
  responseStatus: r.response_status,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Minutes to wait before each retry; the first try plus these makes 6 tries in all. */
const RETRY_MINUTES = [1, 5, 30, 120, 480];
const MAX_FAILURES_IN_ROW = 20;
const LOG_SIZE = 100;
const CURSOR_KEY = 'webhook_event_cursor';
const PATTERN = /^([a-z][a-z0-9_]*|\*)(\.([a-z][a-z0-9_]*|\*)){1,3}$/;

const hookInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    url: z.url({ protocol: /^https$/, error: 'must be an https:// address' }).max(2000),
    events: z
      .array(z.string().trim().regex(PATTERN, 'must look like "deal.won" or "contact.*"'))
      .min(1, 'pick at least one event')
      .max(20),
  })
  .strict();

export type OutgoingWebhookInput = z.input<typeof hookInput>;

function hookRow(ctx: Ctx, id: string): HookRow {
  const row = ctx.db.prepare('SELECT * FROM outgoing_webhooks WHERE id = ?').get(id) as
    HookRow | undefined;
  if (row === undefined) throw notFound('Webhook', id);
  return row;
}

function setMeta(ctx: Ctx, key: string, value: string): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, value);
}

export function getOutgoingWebhook(ctx: Ctx, id: string): OutgoingWebhook {
  return fromRow(hookRow(ctx, id));
}

export function listOutgoingWebhooks(ctx: Ctx): OutgoingWebhook[] {
  return (
    ctx.db.prepare('SELECT * FROM outgoing_webhooks ORDER BY created_at, id').all() as HookRow[]
  ).map(fromRow);
}

/** Adds a hook. Only events from now on are sent, not everything that happened before. */
export function createOutgoingWebhook(ctx: Ctx, input: OutgoingWebhookInput): OutgoingWebhook {
  const v = parseInput(hookInput, input, 'webhook');
  const at = timestamp(ctx);
  const id = ctx.newId();
  ctx.db.transaction(() => {
    if (
      ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(CURSOR_KEY) === undefined
    ) {
      const last = ctx.db.prepare('SELECT max(id) AS id FROM events').get() as {
        id: string | null;
      };
      setMeta(ctx, CURSOR_KEY, last.id ?? '');
    }
    ctx.db
      .prepare(
        `INSERT INTO outgoing_webhooks (id, name, url, events, secret, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, v.name, v.url, JSON.stringify(v.events), `whsec_${randomToken()}`, at, at);
  })();
  return getOutgoingWebhook(ctx, id);
}

export function updateOutgoingWebhook(
  ctx: Ctx,
  id: string,
  input: Partial<OutgoingWebhookInput>,
): OutgoingWebhook {
  const current = getOutgoingWebhook(ctx, id);
  const v = parseInput(
    hookInput,
    { name: current.name, url: current.url, events: current.events, ...input },
    'webhook',
  );
  ctx.db
    .prepare(
      'UPDATE outgoing_webhooks SET name = ?, url = ?, events = ?, updated_at = ? WHERE id = ?',
    )
    .run(v.name, v.url, JSON.stringify(v.events), timestamp(ctx), id);
  return getOutgoingWebhook(ctx, id);
}

/** Turns a hook off (waiting deliveries are dropped) or back on (failures start again at 0). */
export function setOutgoingWebhookDisabled(
  ctx: Ctx,
  id: string,
  disabled: boolean,
  reason: string | null = null,
): OutgoingWebhook {
  hookRow(ctx, id);
  const at = timestamp(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE outgoing_webhooks SET disabled_at = ?, disabled_reason = ?, failures_in_row = 0,
           updated_at = ? WHERE id = ?`,
      )
      .run(disabled ? at : null, disabled ? reason : null, at, id);
    if (disabled) {
      ctx.db
        .prepare(
          `UPDATE webhook_deliveries SET status = 'cancelled', next_attempt_at = NULL, updated_at = ?
           WHERE webhook_id = ? AND status = 'pending'`,
        )
        .run(at, id);
    }
  })();
  return getOutgoingWebhook(ctx, id);
}

export function deleteOutgoingWebhook(ctx: Ctx, id: string): { deleted: true } {
  hookRow(ctx, id);
  ctx.db.prepare('DELETE FROM outgoing_webhooks WHERE id = ?').run(id);
  return { deleted: true };
}

/** The hook's latest deliveries, newest first (at most 100 are kept). */
export function listWebhookDeliveries(ctx: Ctx, id: string): WebhookDelivery[] {
  hookRow(ctx, id);
  return (
    ctx.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?')
      .all(id, LOG_SIZE) as DeliveryRow[]
  ).map(deliveryFromRow);
}

/**
 * The headers that prove a post came from SAM: `X-SAM-Timestamp` (seconds since 1970) and
 * `X-SAM-Signature`, which is `sha256=` + the HMAC-SHA256 of "<timestamp>.<body>" with the
 * hook's secret.
 */
export function signOutgoingWebhook(
  secret: string,
  body: string,
  at: Date,
): { 'X-SAM-Timestamp': string; 'X-SAM-Signature': string } {
  const ts = String(Math.floor(at.getTime() / 1000));
  return {
    'X-SAM-Timestamp': ts,
    'X-SAM-Signature': `sha256=${hmacSha256(secret, `${ts}.${body}`)}`,
  };
}

/**
 * The JSON for one event, built when it is sent (not when it is queued), so a person erased
 * in the meantime is never sent. Null when there is nothing left to send.
 */
function eventBody(ctx: Ctx, eventId: string, deliveryId: string): string | null {
  const e = ctx.db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as
    | {
        id: string;
        type: string;
        contact_id: string | null;
        company_id: string | null;
        deal_id: string | null;
        occurred_at: string;
        properties: string;
      }
    | undefined;
  if (e === undefined || e.properties === '{"erased":true}') return null;
  const c = e.contact_id === null ? null : getContact(ctx, e.contact_id);
  return JSON.stringify({
    id: deliveryId,
    event: {
      id: e.id,
      type: e.type,
      occurredAt: e.occurred_at,
      contactId: e.contact_id,
      companyId: e.company_id,
      dealId: e.deal_id,
      properties: JSON.parse(e.properties) as unknown,
    },
    contact:
      c === null
        ? null
        : { id: c.id, email: c.email, firstName: c.firstName, lastName: c.lastName },
  });
}

const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

/** One post. Returns the answer's status code, or throws with a short reason. */
async function post(
  hook: HookRow,
  deliveryId: string,
  eventType: string,
  body: string,
  at: Date,
  deps: OutgoingWebhookDeps,
): Promise<number> {
  const url = new URL(hook.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) === 0 ? await (deps.lookup ?? defaultLookup)(host) : [host];
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error(`${url.hostname} is not a public internet address`);
  }
  const res = await (deps.fetch ?? fetch)(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'SAM-Webhook/1',
      'X-SAM-Event': eventType,
      'X-SAM-Delivery': deliveryId,
      ...signOutgoingWebhook(hook.secret, body, at),
    },
    body,
  });
  await res.body?.cancel();
  if (res.status < 200 || res.status >= 300) {
    throw Object.assign(new Error(`${url.hostname} answered ${String(res.status)}`), {
      status: res.status,
    });
  }
  return res.status;
}

function prune(ctx: Ctx, webhookId: string): void {
  ctx.db
    .prepare(
      `DELETE FROM webhook_deliveries WHERE webhook_id = ? AND status <> 'pending' AND id NOT IN
         (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?)`,
    )
    .run(webhookId, webhookId, LOG_SIZE);
}

/** Tries one waiting delivery and records how it went. */
async function attempt(ctx: Ctx, d: DeliveryRow, deps: OutgoingWebhookDeps): Promise<void> {
  const hook = hookRow(ctx, d.webhook_id);
  const at = timestamp(ctx);
  const done = (status: WebhookDelivery['status'], fields: Partial<DeliveryRow>) => {
    ctx.db
      .prepare(
        `UPDATE webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?,
           response_status = ?, error = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        status,
        fields.attempts ?? d.attempts,
        fields.next_attempt_at ?? null,
        fields.response_status ?? null,
        fields.error ?? null,
        at,
        d.id,
      );
  };
  const body = d.event_id === null ? null : eventBody(ctx, d.event_id, d.id);
  if (body === null) {
    done('cancelled', { error: 'The event or the person it was about is gone' });
    return;
  }
  const attempts = d.attempts + 1;
  try {
    const status = await post(hook, d.id, d.event_type, body, ctx.now(), deps);
    ctx.db.transaction(() => {
      done('sent', { attempts, response_status: status });
      ctx.db.prepare('UPDATE outgoing_webhooks SET failures_in_row = 0 WHERE id = ?').run(hook.id);
    })();
  } catch (error) {
    const wait = RETRY_MINUTES[attempts - 1];
    const fields = {
      attempts,
      response_status: (error as { status?: number }).status ?? null,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    };
    ctx.db.transaction(() => {
      if (wait === undefined) done('failed', fields);
      else {
        const next = new Date(ctx.now().getTime() + wait * 60_000).toISOString();
        done('pending', { ...fields, next_attempt_at: next });
      }
      ctx.db
        .prepare('UPDATE outgoing_webhooks SET failures_in_row = failures_in_row + 1 WHERE id = ?')
        .run(hook.id);
    })();
    if (hook.failures_in_row + 1 >= MAX_FAILURES_IN_ROW) turnOffFailing(ctx, hook);
  }
}

function turnOffFailing(ctx: Ctx, hook: HookRow): void {
  ctx.db.transaction(() => {
    setOutgoingWebhookDisabled(
      ctx,
      hook.id,
      true,
      `Turned off after ${String(MAX_FAILURES_IN_ROW)} failed tries in a row`,
    );
    recordEvent(ctx, {
      type: 'webhook.disabled',
      anonymousId: `webhook:${hook.id}`,
      source: 'system',
      properties: { webhookId: hook.id, name: hook.name },
    });
  })();
}

/**
 * One pass of the background job: queues new events for the hooks that want them, then
 * posts what is due. Safe to run as often as you like.
 */
export async function runOutgoingWebhooks(
  ctx: Ctx,
  deps: OutgoingWebhookDeps = {},
  options: { maxEvents?: number; maxDeliveries?: number } = {},
): Promise<{ queued: number; tried: number }> {
  const result = { queued: 0, tried: 0 };
  const cursor = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .get(CURSOR_KEY) as { value: string } | undefined;
  if (cursor === undefined) return result;
  const hooks = (
    ctx.db.prepare('SELECT * FROM outgoing_webhooks WHERE disabled_at IS NULL').all() as HookRow[]
  ).map(fromRow);
  const insert = ctx.db.prepare(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status,
       next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
  );
  const events = eventsAfter(ctx, cursor.value, options.maxEvents ?? 500);
  ctx.db.transaction(() => {
    const at = timestamp(ctx);
    for (const e of events) {
      for (const h of hooks) {
        if (!h.events.some((p) => eventMatches(p, e.type))) continue;
        insert.run(ctx.newId(), h.id, e.id, e.type, at, at, at);
        result.queued += 1;
      }
    }
    const last = events.at(-1);
    if (last !== undefined) setMeta(ctx, CURSOR_KEY, last.id);
  })();
  const due = ctx.db
    .prepare(
      `SELECT d.* FROM webhook_deliveries d JOIN outgoing_webhooks h ON h.id = d.webhook_id
       WHERE d.status = 'pending' AND h.disabled_at IS NULL AND d.next_attempt_at <= ?
       ORDER BY d.next_attempt_at, d.id LIMIT ?`,
    )
    .all(timestamp(ctx), options.maxDeliveries ?? 100) as DeliveryRow[];
  for (const d of due) {
    // An earlier delivery in this pass may have turned the hook off.
    if (hookRow(ctx, d.webhook_id).disabled_at !== null) continue;
    await attempt(ctx, d, deps);
    prune(ctx, d.webhook_id);
    result.tried += 1;
  }
  return result;
}

/** Posts a "webhook.test" event now, so the business can check the other app receives it. */
export async function testOutgoingWebhook(
  ctx: Ctx,
  id: string,
  deps: OutgoingWebhookDeps = {},
): Promise<WebhookDelivery> {
  const hook = hookRow(ctx, id);
  const deliveryId = ctx.newId();
  const at = timestamp(ctx);
  const body = JSON.stringify({
    id: deliveryId,
    event: {
      id: null,
      type: 'webhook.test',
      occurredAt: at,
      properties: { message: 'This is a test from SAM' },
    },
    contact: null,
  });
  let status: number | null = null;
  let error: string | null = null;
  try {
    status = await post(hook, deliveryId, 'webhook.test', body, ctx.now(), deps);
  } catch (e) {
    status = (e as { status?: number }).status ?? null;
    error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }
  ctx.db
    .prepare(
      `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempts,
         response_status, error, created_at, updated_at)
       VALUES (?, ?, NULL, 'webhook.test', ?, 1, ?, ?, ?, ?)`,
    )
    .run(deliveryId, id, error === null ? 'sent' : 'failed', status, error, at, at);
  prune(ctx, id);
  return deliveryFromRow(
    ctx.db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?').get(deliveryId) as DeliveryRow,
  );
}

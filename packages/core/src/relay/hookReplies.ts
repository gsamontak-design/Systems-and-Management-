import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { anyWebhookReply, webhookReply, type WebhookReply } from '../workflows/webhookReply.js';
import { getRelayConnection, oldRelay, receiveRelayHook, type RelayItem } from './relay.js';

/**
 * "Reply to a webhook" through the online relay. Switched on by the owner, SAM keeps a question
 * open at the relay, gets a webhook the moment it arrives and sends back what the automation
 * chose. With this computer off or asleep the sender gets the relay's usual answer, as before.
 */
const KEY = 'hook_replies';
/** Longer than the relay keeps a question open (its HOLD_MS). */
const TIMEOUT_MS = 40_000;

export function hookRepliesOn(ctx: Ctx): boolean {
  return (
    ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY) === 'yes'
  );
}

/** Whether SAM should be asking the relay now. */
export function wantsRelayHooks(ctx: Ctx): boolean {
  return hookRepliesOn(ctx) && getRelayConnection(ctx) !== null && anyWebhookReply(ctx);
}

async function relay(
  ctx: Ctx,
  fetchImpl: typeof fetch,
  path: string,
  body?: unknown,
): Promise<Response> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('CONFLICT', 'Connect the online relay first');
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/hooks${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) throw oldRelay('choosing the reply to a webhook');
  if (!res.ok) throw new SamError('CONFLICT', `The relay answered ${String(res.status)}`);
  return res;
}

/** Turning it on first looks whether the relay can do it. */
export async function setHookReplies(
  ctx: Ctx,
  on: boolean,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (on) await relay(ctx, fetchImpl, '/next?hold=no');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, on ? 'yes' : 'no');
  audit(ctx, {
    action: 'relay.hook_replies',
    summary: `Automations ${on ? 'can' : 'can no longer'} answer webhooks through the online relay`,
  });
}

/** Waits at the relay for new webhooks; an empty list after about half a minute without any. */
export async function nextRelayHooks(ctx: Ctx, fetchImpl: typeof fetch): Promise<RelayItem[]> {
  const res = await relay(ctx, fetchImpl, '/next');
  return ((await res.json()) as { items: RelayItem[] }).items;
}

/**
 * Takes one webhook in and answers its sender. The relay also keeps it in the inbox, so it is
 * never lost here; collected again there, it is still the same event.
 */
export async function answerRelayHook(
  ctx: Ctx,
  registry: ActionRegistry,
  item: RelayItem,
  fetchImpl: typeof fetch,
): Promise<void> {
  const conn = getRelayConnection(ctx);
  if (conn === null) return;
  let reply: WebhookReply | null = null;
  try {
    const event = receiveRelayHook(ctx, conn.siteId, item);
    if (event !== null) reply = await webhookReply(ctx, registry, event);
  } finally {
    // Also after a problem, so nobody waits for nothing. Why is told to the owner, not to them.
    await relay(ctx, fetchImpl, '/answer', { id: item.id, reply });
  }
}

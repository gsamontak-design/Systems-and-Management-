import { timestamp, type Ctx } from '../crm/context.js';
import { sha256 } from '../security/secrets.js';
import { parseFeed, type FeedTrigger } from './feedItems.js';
import { listWorkflows } from './store.js';
import { fetchFeed, type WebRequestDeps } from './webRequest.js';

/**
 * Checks the feeds that start automations. The first check after an automation is switched on
 * (or given another feed) only writes down what is already there. After that every new item
 * is kept as due, and the engine starts the automation with it (see startFeedItems).
 */
const EVERY_MS = 15 * 60_000;

interface CheckRow {
  url: string;
  checked_at: string;
  ready: number;
  error: string | null;
}

const checkRow = (ctx: Ctx, workflowId: string) =>
  ctx.db.prepare('SELECT * FROM feed_checks WHERE workflow_id = ?').get(workflowId) as
    CheckRow | undefined;

export interface FeedStatus {
  checkedAt: string;
  /** Why the last check failed, in plain words, or null when it went well. */
  error: string | null;
  /** Items found that have not started the automation yet. */
  waiting: number;
}

/** How the last check of an automation's feed went, or null before the first one. */
export function feedStatus(ctx: Ctx, workflowId: string): FeedStatus | null {
  const row = checkRow(ctx, workflowId);
  if (row === undefined) return null;
  const waiting = ctx.db
    .prepare('SELECT COUNT(*) FROM feed_items WHERE workflow_id = ? AND due = 1')
    .pluck()
    .get(workflowId) as number;
  return { checkedAt: row.checked_at, error: row.error, waiting };
}

async function checkFeed(
  ctx: Ctx,
  workflowId: string,
  trigger: FeedTrigger,
  deps: WebRequestDeps,
): Promise<void> {
  let items: ReturnType<typeof parseFeed> = [];
  let error: string | null = null;
  try {
    const { text, url } = await fetchFeed(trigger.url, deps);
    items = parseFeed(text, url);
  } catch (e) {
    error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }
  ctx.db.transaction(() => {
    // It may have been deleted, switched off or given another feed while the feed was read.
    const now = listWorkflows(ctx, 'active').find((w) => w.id === workflowId)?.definition.trigger;
    if (now?.type !== 'feed' || now.url !== trigger.url) return;
    if (checkRow(ctx, workflowId)?.url !== trigger.url) {
      ctx.db.prepare('DELETE FROM feed_checks WHERE workflow_id = ?').run(workflowId);
    }
    const ready = checkRow(ctx, workflowId)?.ready === 1;
    const at = timestamp(ctx);
    ctx.db
      .prepare(
        `INSERT INTO feed_checks (workflow_id, url, checked_at, ready, error) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET checked_at = excluded.checked_at,
           ready = excluded.ready, error = excluded.error`,
      )
      .run(workflowId, trigger.url, at, ready || error === null ? 1 : 0, error);
    const add = ctx.db.prepare(
      `INSERT INTO feed_items (workflow_id, item_key, due, item, seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workflow_id, item_key) DO NOTHING`,
    );
    // Feeds put the newest first; they start the automation in the order they came out.
    for (const { key, item } of items.reverse()) {
      add.run(workflowId, sha256(key), ready ? 1 : 0, ready ? JSON.stringify(item) : '{}', at);
    }
  })();
}

/** Whether there is a feed to check, or one switched off that must be forgotten. */
export function hasFeeds(ctx: Ctx): boolean {
  return (
    listWorkflows(ctx, 'active').some((w) => w.definition.trigger.type === 'feed') ||
    ctx.db.prepare('SELECT 1 FROM feed_checks').get() !== undefined
  );
}

/** Checks every feed that is due. A feed that can't be read is noted on its automation. */
export async function checkFeeds(ctx: Ctx, deps: WebRequestDeps = {}): Promise<void> {
  // Switched off: what comes out meanwhile is skipped, so it starts afresh when it is back on.
  ctx.db
    .prepare(
      "DELETE FROM feed_checks WHERE workflow_id NOT IN (SELECT id FROM workflows WHERE status = 'active')",
    )
    .run();
  const before = new Date(ctx.now().getTime() - EVERY_MS).toISOString();
  for (const wf of listWorkflows(ctx, 'active')) {
    const t = wf.definition.trigger;
    if (t.type !== 'feed') continue;
    const last = checkRow(ctx, wf.id);
    if (last?.url === t.url && last.checked_at > before) continue;
    await checkFeed(ctx, wf.id, t, deps);
  }
}

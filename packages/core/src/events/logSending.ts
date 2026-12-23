import { z } from 'zod';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { randomToken } from '../security/secrets.js';
import { audit } from '../team/audit.js';
import { eventsAfter, recordEvent } from './events.js';
import { signOutgoingWebhook } from './outgoingWebhooks.js';

/**
 * Sends SAM's own log (who did what, sign-ins, automations that failed) to the tool an IT
 * team watches its programs with. Two ways that most tools take: OpenTelemetry logs over
 * HTTP, and a plain signed post. Unless names are asked for, only what kind of thing happened,
 * when, and SAM's own ids are sent, so no customer can be recognised.
 *
 * Entries go out in order and at least once: the place reached moves on only after the other
 * side said yes. When it keeps saying no, SAM stops and tells the team.
 */
export const LOG_TOPICS = {
  signins: 'Sign-ins, the team, roles and keys',
  problems: 'Automations that failed',
  changes: 'Everything else people, apps and the AI changed',
} as const;
export type LogTopic = keyof typeof LOG_TOPICS;
export const LOG_WAYS = ['otlp', 'webhook'] as const;

export interface LogTarget {
  id: string;
  name: string;
  kind: (typeof LOG_WAYS)[number];
  url: string;
  topics: LogTopic[];
  /** Also sends the sentence about it and people's names, which can name customers. */
  withNames: boolean;
  sentCount: number;
  failuresInRow: number;
  nextTryAt: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  stoppedAt: string | null;
  stoppedReason: string | null;
  /** What the receiver checks our signature with; only for a plain signed post. */
  secret: string | null;
  /** Whether a sign-in line for the tool is saved (never shown again). */
  hasSignIn: boolean;
}

interface Row {
  id: string;
  name: string;
  kind: LogTarget['kind'];
  url: string;
  topics: string;
  with_names: number;
  audit_cursor: string;
  event_cursor: string;
  sent_count: number;
  failures_in_row: number;
  next_try_at: string | null;
  last_sent_at: string | null;
  last_error: string | null;
  stopped_at: string | null;
  stopped_reason: string | null;
}

/** Under "app:", so it is encrypted and left out of a practice copy like every connection. */
const secretKey = (id: string) => `app:log-sending:${id}`;

function fromRow(ctx: Ctx, r: Row): LogTarget {
  const saved = readSecret(ctx, secretKey(r.id));
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    url: r.url,
    topics: JSON.parse(r.topics) as LogTopic[],
    withNames: r.with_names === 1,
    sentCount: r.sent_count,
    failuresInRow: r.failures_in_row,
    nextTryAt: r.next_try_at,
    lastSentAt: r.last_sent_at,
    lastError: r.last_error,
    stoppedAt: r.stopped_at,
    stoppedReason: r.stopped_reason,
    secret: r.kind === 'webhook' ? saved : null,
    hasSignIn: r.kind === 'otlp' && saved !== null,
  };
}

function row(ctx: Ctx, id: string): Row {
  const r = ctx.db.prepare('SELECT * FROM log_targets WHERE id = ?').get(id) as Row | undefined;
  if (r === undefined) throw notFound('Log target', id);
  return r;
}

export const getLogTarget = (ctx: Ctx, id: string): LogTarget => fromRow(ctx, row(ctx, id));

export function listLogTargets(ctx: Ctx): LogTarget[] {
  return (ctx.db.prepare('SELECT * FROM log_targets ORDER BY created_at, id').all() as Row[]).map(
    (r) => fromRow(ctx, r),
  );
}

const targetSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    kind: z.enum(LOG_WAYS),
    url: z.url({ protocol: /^https$/, error: 'must be an https:// address' }).max(2000),
    topics: z
      .array(z.enum(Object.keys(LOG_TOPICS) as LogTopic[]))
      .min(1, 'pick at least one thing to send')
      .max(3),
    withNames: z.boolean(),
    /** The Authorization line the tool asks for. Left out, a saved one stays; empty removes it. */
    authorization: z
      .string()
      .trim()
      .max(2000)
      .regex(/^[\x20-\x7e]*$/, 'must be one line of plain letters, digits and signs')
      .optional(),
  })
  .strict();
export type LogTargetInput = z.input<typeof targetSchema>;

const last = (ctx: Ctx, table: 'audit_log' | 'events') =>
  (ctx.db.prepare(`SELECT max(id) AS id FROM ${table}`).get() as { id: string | null }).id ?? '';

/** Adds a target (from now on, not what happened before) or changes one. */
export function saveLogTarget(ctx: Ctx, input: LogTargetInput, id?: string): LogTarget {
  const v = parseInput(targetSchema, input, 'log target');
  const at = timestamp(ctx);
  const before = id === undefined ? null : row(ctx, id);
  const targetId = before?.id ?? ctx.newId();
  // A saved sign-in belongs to the tool it was typed in for, not to a new address.
  const moved = before !== null && (before.url !== v.url || before.kind !== v.kind);
  ctx.db.transaction(() => {
    const fields = [v.name, v.kind, v.url, JSON.stringify([...new Set(v.topics)])];
    const names = v.withNames ? 1 : 0;
    if (before === null) {
      ctx.db
        .prepare(
          `INSERT INTO log_targets (id, name, kind, url, topics, with_names, audit_cursor,
             event_cursor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(targetId, ...fields, names, last(ctx, 'audit_log'), last(ctx, 'events'), at, at);
    } else {
      ctx.db
        .prepare(
          `UPDATE log_targets SET name = ?, kind = ?, url = ?, topics = ?, with_names = ?,
             next_try_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(...fields, names, at, targetId);
    }
    if (v.kind === 'webhook') {
      if (before === null || moved) saveSecret(ctx, secretKey(targetId), `whsec_${randomToken()}`);
    } else if (v.authorization !== undefined && v.authorization !== '') {
      saveSecret(ctx, secretKey(targetId), v.authorization);
    } else if (moved || v.authorization === '') {
      forget(ctx, targetId);
    }
    audit(ctx, {
      action: 'log_target.saved',
      objectType: 'log_target',
      objectId: targetId,
      summary: `${before === null ? 'Started' : 'Changed'} sending SAM’s log to ${new URL(v.url).hostname}`,
    });
  })();
  return getLogTarget(ctx, targetId);
}

function forget(ctx: Ctx, id: string): void {
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(secretKey(id));
}

export function deleteLogTarget(ctx: Ctx, id: string): { deleted: true } {
  const r = row(ctx, id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM log_targets WHERE id = ?').run(id);
    forget(ctx, id);
    audit(ctx, {
      action: 'log_target.deleted',
      objectType: 'log_target',
      objectId: id,
      summary: `Stopped sending SAM’s log to ${new URL(r.url).hostname}`,
    });
  })();
  return { deleted: true };
}

/** Goes on after it was stopped, from where it stopped: nothing is skipped. */
export function restartLogTarget(ctx: Ctx, id: string): LogTarget {
  row(ctx, id);
  ctx.db
    .prepare(
      `UPDATE log_targets SET stopped_at = NULL, stopped_reason = NULL, failures_in_row = 0,
         next_try_at = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(timestamp(ctx), id);
  return getLogTarget(ctx, id);
}

// ---- What is sent ---------------------------------------------------------------------------

export interface LogEntry {
  id: string;
  at: string;
  topic: LogTopic;
  level: 'info' | 'warning' | 'error';
  action: string;
  actorKind: string;
  actorId: string | null;
  objectType: string | null;
  objectId: string | null;
  /** Only when names were asked for. */
  actorName?: string | null;
  text?: string;
}

const SIGN_INS =
  /^(login|user|role|passkey|api_key|outside|outside_ai|phone|ai_connection)\.|two_step|^app\.(createUser|updateUser|disableUser|saveRole|deleteRole|setUserAccess)$/;
/** SAM's own ids say nothing about anybody; anything else in their place might. */
const ownId = (id: string | null) => (id !== null && /^[0-9A-Z]{26}$/.test(id) ? id : null);

/** The next entries after the place this target has reached, and the places after them. */
function nextEntries(
  ctx: Ctx,
  r: Row,
  max: number,
): { entries: LogEntry[]; audit: string; event: string; more: boolean } {
  const topics = JSON.parse(r.topics) as LogTopic[];
  const named = r.with_names === 1;
  const log = ctx.db
    .prepare('SELECT * FROM audit_log WHERE id > ? ORDER BY id LIMIT ?')
    .all(r.audit_cursor, max) as {
    id: string;
    at: string;
    actor_kind: string;
    actor_id: string | null;
    actor_name: string | null;
    action: string;
    object_type: string | null;
    object_id: string | null;
    summary: string;
  }[];
  const events = eventsAfter(ctx, r.event_cursor, max);
  const entries: LogEntry[] = log.map((a) => ({
    id: a.id,
    at: a.at,
    topic: SIGN_INS.test(a.action) ? 'signins' : 'changes',
    level: /failed|refused/.test(a.action) ? 'warning' : 'info',
    action: a.action,
    actorKind: a.actor_kind,
    actorId: ownId(a.actor_id),
    objectType: a.object_type,
    objectId: ownId(a.object_id),
    ...(named ? { actorName: a.actor_name, text: a.summary } : {}),
  }));
  for (const e of events) {
    if (e.type !== 'workflow.failed') continue;
    const { workflowId, error } = e.properties;
    entries.push({
      ...{ id: e.id, at: e.occurredAt, topic: 'problems', level: 'error', action: e.type },
      ...{ actorKind: 'workflow', actorId: null, objectType: 'workflow' },
      objectId: ownId(typeof workflowId === 'string' ? workflowId : null),
      ...(named && typeof error === 'string' ? { text: error.slice(0, 500) } : {}),
    });
  }
  return {
    entries: entries.filter((e) => topics.includes(e.topic)).sort((a, b) => (a.id < b.id ? -1 : 1)),
    audit: log.at(-1)?.id ?? r.audit_cursor,
    event: events.at(-1)?.id ?? r.event_cursor,
    more: log.length === max || events.length === max,
  };
}

const SEVERITY = { info: [9, 'INFO'], warning: [13, 'WARN'], error: [17, 'ERROR'] } as const;
const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** Entries as an OpenTelemetry logs request (OTLP over HTTP, as JSON). */
export function otlpBody(entries: LogEntry[], now: Date): string {
  const nano = (iso: string) => `${String(Date.parse(iso))}000000`;
  return JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: [attribute('service.name', 'sam')] },
        scopeLogs: [
          {
            scope: { name: 'sam.log' },
            logRecords: entries.map((e) => ({
              timeUnixNano: nano(e.at),
              observedTimeUnixNano: nano(now.toISOString()),
              severityNumber: SEVERITY[e.level][0],
              severityText: SEVERITY[e.level][1],
              body: { stringValue: e.text ?? e.action },
              attributes: Object.entries({
                'log.record.uid': e.id,
                'event.name': e.action,
                'sam.topic': e.topic,
                'sam.actor.kind': e.actorKind,
                'sam.actor.id': e.actorId,
                'sam.actor.name': e.actorName,
                'sam.object.type': e.objectType,
                'sam.object.id': e.objectId,
              }).flatMap(([k, v]) => (v == null ? [] : [attribute(k, v)])),
            })),
          },
        ],
      },
    ],
  });
}

async function post(ctx: Ctx, r: Row, entries: LogEntry[], deps: PublicFetchDeps): Promise<void> {
  const url = new URL(r.url);
  const secret = readSecret(ctx, secretKey(r.id));
  // The Keychain may say no for now; an unsigned post would be refused or, worse, trusted.
  if (r.kind === 'webhook' && secret === null) {
    throw new Error('The secret for signing can’t be opened on this Mac now');
  }
  const body =
    r.kind === 'otlp' ? otlpBody(entries, ctx.now()) : JSON.stringify({ source: 'sam', entries });
  const res = await publicFetch(
    url,
    {
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'SAM-Log/1',
        ...(r.kind === 'webhook'
          ? signOutgoingWebhook(secret ?? '', body, ctx.now())
          : secret === null
            ? {}
            : { Authorization: secret }),
      },
      body,
    },
    deps,
  );
  await res.body?.cancel();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${url.hostname} answered ${String(res.status)}`);
  }
}

/** Sends one made-up entry now, so it can be looked for in the tool. */
export async function testLogTarget(
  ctx: Ctx,
  id: string,
  deps: PublicFetchDeps = {},
): Promise<{ ok: boolean; error: string | null }> {
  const entry: LogEntry = {
    ...{ id: ctx.newId(), at: timestamp(ctx), topic: 'changes', level: 'info' },
    ...{ action: 'log_target.test', actorKind: 'system', actorId: null },
    ...{ objectType: 'log_target', objectId: id, text: 'A test from SAM' },
  };
  try {
    await post(ctx, row(ctx, id), [entry], deps);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: words(error) };
  }
}

const words = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 300);

const BATCH = 200;
/** Batches sent to one target in one pass, so a long wait is caught up without hogging. */
const BATCHES = 5;
/** Minutes until the next try, by how often it failed in a row; the last one repeats. */
const WAIT_MINUTES = [1, 5, 15, 60, 120];
/** With the waits above this is a little over a day of trying. */
const MAX_FAILURES = 16;

function failed(ctx: Ctx, r: Row, error: unknown): void {
  const failures = r.failures_in_row + 1;
  const wait = WAIT_MINUTES[Math.min(failures, WAIT_MINUTES.length) - 1] ?? 120;
  const stop = failures >= MAX_FAILURES;
  const reason = `Stopped after ${String(MAX_FAILURES)} failed tries in a row`;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE log_targets SET failures_in_row = ?, last_error = ?, next_try_at = ?,
           stopped_at = ?, stopped_reason = ? WHERE id = ?`,
      )
      .run(
        failures,
        words(error),
        stop ? null : new Date(ctx.now().getTime() + wait * 60_000).toISOString(),
        stop ? timestamp(ctx) : null,
        stop ? reason : null,
        r.id,
      );
    if (!stop) return;
    recordEvent(ctx, {
      type: 'logs.stopped',
      anonymousId: `logs:${r.id}`,
      source: 'system',
      properties: { targetId: r.id, name: r.name },
    });
  })();
}

export const hasLogTargets = (ctx: Ctx): boolean =>
  ctx.db.prepare('SELECT 1 FROM log_targets WHERE stopped_at IS NULL LIMIT 1').get() !== undefined;

/** One pass of the background job: sends every target what is new for it. */
export async function sendLogs(ctx: Ctx, deps: PublicFetchDeps = {}): Promise<number> {
  const due = ctx.db
    .prepare(
      `SELECT id FROM log_targets WHERE stopped_at IS NULL
         AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY id`,
    )
    .pluck()
    .all(timestamp(ctx)) as string[];
  let sent = 0;
  for (const id of due) {
    for (let i = 0; i < BATCHES; i += 1) {
      const r = ctx.db.prepare('SELECT * FROM log_targets WHERE id = ?').get(id) as Row | undefined;
      // Deleted while an earlier batch was on its way.
      if (r === undefined) break;
      const next = nextEntries(ctx, r, BATCH);
      try {
        if (next.entries.length > 0) await post(ctx, r, next.entries, deps);
      } catch (error) {
        failed(ctx, r, error);
        break;
      }
      const n = next.entries.length;
      ctx.db
        .prepare(
          `UPDATE log_targets SET audit_cursor = ?, event_cursor = ?, sent_count = sent_count + ?,
             failures_in_row = 0, next_try_at = NULL, last_error = NULL,
             last_sent_at = CASE WHEN ? > 0 THEN ? ELSE last_sent_at END WHERE id = ?`,
        )
        .run(next.audit, next.event, n, n, timestamp(ctx), id);
      sent += n;
      if (!next.more) break;
    }
  }
  return sent;
}

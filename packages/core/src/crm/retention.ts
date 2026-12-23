import { z } from 'zod';
import { backupNow } from '../config/backups.js';
import type { Workspace } from '../config/workspace.js';
import { isSamError } from '../errors.js';
import { businessToday } from '../revenue/documents.js';
import { audit } from '../team/audit.js';
import { storedChatFiles } from '../channels/chatFiles.js';
import { getContact } from './contacts.js';
import type { Ctx } from './context.js';
import { removeStoredFile } from './files.js';
import { erasureConfirmation, eraseContact } from './privacy.js';
import { parseInput } from './validation.js';

/**
 * Deletes old data by rule, so the business keeps only what it needs. Off until the owner
 * turns a rule on. Nothing to do with money is ever touched: not invoices, quotes, payments,
 * orders or contracts, nor anyone or anything they belong to. A backup is made first, and
 * what was deleted is in the activity log.
 */
export const RETENTION_KINDS = ['visits', 'emails', 'runs', 'chats', 'tickets', 'people'] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];

const months = z.number().int().min(3, 'keep at least 3 months').max(240).nullable();
const schema = z
  .object({
    visits: months,
    emails: months,
    runs: months,
    chats: months,
    tickets: months,
    people: months,
  })
  .strict();
/** How many months to keep each kind; null keeps it for good. */
export type RetentionRules = z.infer<typeof schema>;

const KEY = 'retention';
const OFF: RetentionRules = {
  visits: null,
  emails: null,
  runs: null,
  chats: null,
  tickets: null,
  people: null,
};

interface Stored {
  rules: RetentionRules;
  /** The business day it last ran. */
  lastRunOn: string | null;
}

function stored(ctx: Ctx): Stored {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? { rules: OFF, lastRunOn: null } : (JSON.parse(row.value) as Stored);
}

function store(ctx: Ctx, value: Stored): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(value));
}

export const getRetention = (ctx: Ctx): Stored => stored(ctx);

export function saveRetention(ctx: Ctx, input: RetentionRules): Stored {
  const rules = parseInput(schema, input, 'rules for old data');
  store(ctx, { ...stored(ctx), rules });
  audit(ctx, {
    action: 'retention.saved',
    summary: 'Changed the rules for deleting old data',
    details: rules,
  });
  return stored(ctx);
}

/**
 * Tables that hold only traces of a person (what they opened, which lists they are in). A
 * person with a row in any other table that names contacts is kept, so a table added later
 * protects them until someone decides otherwise.
 */
const TRACES = new Set([
  'contact_emails',
  'contact_scores',
  'e_invoice_buyers',
  'enrollments',
  'events',
  'form_files',
  'identities',
  'messages',
  'opt_in_requests',
  'own_survey_answers',
  'portal_links',
  'portal_shares',
  'portal_uploads',
  'segment_members',
  'subscriptions',
  'topic_optouts',
]);

function heldBy(ctx: Ctx): string {
  const links = ctx.db
    .prepare(
      `SELECT m.name AS "table", f."from" AS "column" FROM sqlite_master m
       JOIN pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND f."table" = 'contacts'`,
    )
    .all() as { table: string; column: string }[];
  return links
    .filter((l) => !TRACES.has(l.table))
    .map((l) => ` AND NOT EXISTS (SELECT 1 FROM "${l.table}" x WHERE x."${l.column}" = c.id)`)
    .join('');
}

/** What each rule picks: every id is of something older than the cutoff (@before). */
const PICK: Record<RetentionKind, (ctx: Ctx) => string> = {
  visits: () => "SELECT id FROM events WHERE type = 'page.viewed' AND occurred_at < @before",
  emails: () =>
    `SELECT id FROM events WHERE type IN ('email.opened', 'email.clicked', 'robot.email_opened',
       'robot.email_clicked') AND occurred_at < @before`,
  runs: () => "SELECT id FROM enrollments WHERE status <> 'active' AND finished_at < @before",
  chats: () => "SELECT id FROM chats WHERE status = 'closed' AND last_message_at < @before",
  // Time worked on a ticket may be billed, so those stay, and so do ones with files.
  tickets: () => `SELECT id FROM tickets t WHERE status = 'closed' AND closed_at < @before
    AND NOT EXISTS (SELECT 1 FROM time_entries x WHERE x.ticket_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM files x WHERE x.ticket_id = t.id)`,
  people: (ctx) => `SELECT c.id FROM contacts c
    WHERE c.created_at < @before AND c.updated_at < @before
      AND c.lifecycle_stage NOT IN ('customer', 'evangelist')
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.contact_id = c.id AND e.occurred_at >= @before)
      AND NOT EXISTS (SELECT 1 FROM enrollments e WHERE e.contact_id = c.id AND e.status = 'active')
      ${heldBy(ctx)}`,
};

const TABLE = {
  visits: 'events',
  emails: 'events',
  runs: 'enrollments',
  chats: 'chats',
  tickets: 'tickets',
} as const;

function cutoff(ctx: Ctx, keep: number): string {
  const d = ctx.now();
  d.setUTCMonth(d.getUTCMonth() - keep);
  return d.toISOString();
}

export type RetentionCounts = Record<RetentionKind, number>;

/** How many of each kind the rules would delete now. Changes nothing. */
export function previewRetention(ctx: Ctx, input: RetentionRules): RetentionCounts {
  const rules = parseInput(schema, input, 'rules for old data');
  return Object.fromEntries(
    RETENTION_KINDS.map((kind) => {
      const keep = rules[kind];
      if (keep === null) return [kind, 0];
      const count = ctx.db.prepare(`SELECT count(*) FROM (${PICK[kind](ctx)})`).pluck();
      return [kind, count.get({ before: cutoff(ctx, keep) })];
    }),
  ) as RetentionCounts;
}

/** Deletes what the saved rules pick, after a backup. Nothing to delete: no backup either. */
export function runRetention(ctx: Ctx, workspace: Workspace): RetentionCounts {
  const { rules } = stored(ctx);
  const counts = previewRetention(ctx, rules);
  if (Object.values(counts).every((n) => n === 0)) return counts;
  try {
    backupNow(ctx, workspace, 'automatic');
  } catch (error) {
    // One was made this very second: that one will do. Without any, nothing is deleted.
    if (!isSamError(error, 'CONFLICT')) throw error;
  }
  const files: { stored_as: string }[] = [];
  ctx.db.transaction(() => {
    for (const kind of RETENTION_KINDS) {
      const keep = rules[kind];
      if (keep === null || counts[kind] === 0) continue;
      const before = cutoff(ctx, keep);
      if (kind === 'people') {
        const ids = ctx.db.prepare(PICK.people(ctx)).pluck().all({ before }) as string[];
        for (const id of ids) {
          const confirm = erasureConfirmation(getContact(ctx, id));
          eraseContact(ctx, id, confirm, workspace, 'by the rule for old data');
        }
      } else {
        if (kind === 'chats') {
          const ids = ctx.db.prepare(PICK.chats(ctx)).pluck().all({ before }) as string[];
          files.push(...storedChatFiles(ctx, ids));
        }
        ctx.db
          .prepare(`DELETE FROM ${TABLE[kind]} WHERE id IN (${PICK[kind](ctx)})`)
          .run({ before });
      }
    }
    audit(ctx, {
      action: 'retention.deleted',
      summary: 'Deleted old data by the rules in Settings, after a backup',
      details: counts,
    });
  })();
  // Their copies in the backups stay, like the chats themselves.
  for (const file of files) removeStoredFile(workspace, file);
  return counts;
}

/** The daily run. Does nothing while every rule is off. */
export function retentionIfDue(ctx: Ctx, workspace: Workspace): RetentionCounts | null {
  const now = stored(ctx);
  const today = businessToday(ctx);
  if (now.lastRunOn === today || Object.values(now.rules).every((r) => r === null)) return null;
  const counts = runRetention(ctx, workspace);
  store(ctx, { ...now, lastRunOn: today });
  return counts;
}

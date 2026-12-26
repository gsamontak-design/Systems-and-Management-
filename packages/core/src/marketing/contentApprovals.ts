import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { recordEvent } from '../events/events.js';
import { requirePermission, type User } from '../team/users.js';

/**
 * "Approve before publishing" (off by default), like the approval of quotes: marketing emails,
 * landing pages and the social posts SAM puts up need an admin's or owner's yes before they are
 * sent or go live. Changing
 * the content takes the yes away. A page that is already live stays as it was approved until
 * its new version is approved too.
 */
export type ContentKind = 'email' | 'page' | 'post';
export type ContentApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface ContentApproval {
  kind: ContentKind;
  id: string;
  name: string;
  /** Null while nobody has asked for a yes since the last change. */
  status: ContentApprovalStatus | null;
  requestedBy: string | null;
  requestedByName: string | null;
  requestedAt: string | null;
  decidedByName: string | null;
  note: string | null;
  /** When the content last changed; sent back with a decision. */
  updatedAt: string;
}

const KEY = 'marketing_approval';
const TABLES = {
  email: { table: 'email_templates', name: 'name', what: 'Email template' },
  page: { table: 'landing_pages', name: 'title', what: 'Landing page' },
  post: { table: 'social_posts', name: 'text', what: 'Social post' },
} as const;

/** The page's content now, with its running test, as JSON. */
const PAGE_CONTENT = `json_object('title', title, 'description', description, 'accent', accent,
  'blocks', json(blocks), 'test', json((SELECT json_object('id', t.id, 'title', t.title, 'blocks',
  json(t.blocks)) FROM page_tests t WHERE t.page_id = landing_pages.id AND t.ended_at IS NULL)))`;

export function marketingApprovalOn(ctx: Ctx): boolean {
  return ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(KEY) !== undefined;
}

/** Turns the setting on or off. Pages that are live at that moment count as approved. */
export function setMarketingApproval(ctx: Ctx, user: User, on: boolean): { on: boolean } {
  requirePermission(user, 'configure');
  if (on === marketingApprovalOn(ctx)) return { on };
  ctx.db.transaction(() => {
    if (!on) {
      ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(KEY);
      return;
    }
    ctx.db.prepare("INSERT INTO workspace_meta (key, value) VALUES (?, 'on')").run(KEY);
    ctx.db
      .prepare(
        `UPDATE landing_pages SET approval_status = 'approved', approval_decided_by = ?,
           approval_decided_at = ?, approval_note = NULL, approved_content = ${PAGE_CONTENT}
         WHERE published = 1`,
      )
      .run(user.id, timestamp(ctx));
  })();
  return { on };
}

export interface PageContent {
  title: string;
  description: string | null;
  accent: string;
  blocks: unknown;
  /** The running page test's second version, if any (see forms/pageTests.ts). */
  test: { id: string; title: string; blocks: unknown } | null;
}

/** What visitors of a published page should see: with approval on, its last approved version. */
export function livePageContent(ctx: Ctx, pageId: string): PageContent | null {
  const { content } = ctx.db
    .prepare(
      `SELECT ${marketingApprovalOn(ctx) ? 'approved_content' : PAGE_CONTENT} AS content
       FROM landing_pages WHERE id = ?`,
    )
    .get(pageId) as { content: string | null };
  return content === null ? null : (JSON.parse(content) as PageContent);
}

interface Row {
  id: string;
  name: string;
  approval_status: ContentApprovalStatus | null;
  approval_requested_by: string | null;
  requested_by_name: string | null;
  approval_requested_at: string | null;
  decided_by_name: string | null;
  approval_note: string | null;
  updated_at: string;
}

const select = (kind: ContentKind) =>
  `SELECT x.id, x.${TABLES[kind].name} AS name, x.approval_status, x.approval_requested_by,
     r.name AS requested_by_name, x.approval_requested_at, d.name AS decided_by_name,
     x.approval_note, x.updated_at
   FROM ${TABLES[kind].table} x LEFT JOIN users r ON r.id = x.approval_requested_by
     LEFT JOIN users d ON d.id = x.approval_decided_by`;

const fromRow = (kind: ContentKind, r: Row): ContentApproval => ({
  kind,
  id: r.id,
  name: r.name.slice(0, 100),
  status: r.approval_status,
  requestedBy: r.approval_requested_by,
  requestedByName: r.requested_by_name,
  requestedAt: r.approval_requested_at,
  decidedByName: r.decided_by_name,
  note: r.approval_note,
  updatedAt: r.updated_at,
});

export function getContentApproval(ctx: Ctx, kind: ContentKind, id: string): ContentApproval {
  const row = ctx.db.prepare(`${select(kind)} WHERE x.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound(TABLES[kind].what, id);
  return fromRow(kind, row);
}

/** Everything someone asked an admin to approve, oldest first. */
export function pendingContentApprovals(ctx: Ctx): ContentApproval[] {
  return (['email', 'page', 'post'] as const)
    .flatMap((kind) =>
      (ctx.db.prepare(`${select(kind)} WHERE x.approval_status = 'pending'`).all() as Row[]).map(
        (r) => fromRow(kind, r),
      ),
    )
    .sort((a, b) => (a.requestedAt ?? '').localeCompare(b.requestedAt ?? ''));
}

/** Called when the content changes: the old yes (or the waiting question) no longer counts. */
export function clearContentApproval(ctx: Ctx, kind: ContentKind, id: string): void {
  ctx.db
    .prepare(
      `UPDATE ${TABLES[kind].table} SET approval_status = NULL, approval_requested_by = NULL,
         approval_requested_at = NULL, approval_decided_by = NULL, approval_decided_at = NULL,
         approval_note = NULL${kind === 'email' ? ', approved_subjects = NULL' : ''} WHERE id = ?`,
    )
    .run(id);
}

function approvalEvent(
  ctx: Ctx,
  a: ContentApproval,
  type: 'marketing.approval_requested' | 'marketing.approval_decided',
  properties: Record<string, unknown>,
): void {
  recordEvent(ctx, {
    type,
    // The content is about nobody in particular, like a webhook that was turned off.
    anonymousId: `${a.kind}:${a.id}`,
    source: 'user',
    properties: { kind: a.kind, id: a.id, name: a.name, ...properties },
  });
}

export function requestContentApproval(
  ctx: Ctx,
  user: User,
  kind: ContentKind,
  id: string,
): ContentApproval {
  requirePermission(user, 'write');
  const a = getContentApproval(ctx, kind, id);
  if (!marketingApprovalOn(ctx)) {
    throw new SamError('VALIDATION', 'Approval is turned off, so this can go out as it is');
  }
  if (a.status === 'pending' || a.status === 'approved') return a;
  ctx.db.transaction(() => {
    clearContentApproval(ctx, kind, id);
    ctx.db
      .prepare(
        `UPDATE ${TABLES[kind].table} SET approval_status = 'pending', approval_requested_by = ?,
           approval_requested_at = ? WHERE id = ?`,
      )
      .run(user.id, timestamp(ctx), id);
    approvalEvent(ctx, a, 'marketing.approval_requested', { requestedBy: user.id, by: user.name });
  })();
  return getContentApproval(ctx, kind, id);
}

const decisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(2000).nullable().optional(),
    /** The `updatedAt` of what the admin looked at, so nobody approves a newer version unseen. */
    updatedAt: z.string().optional(),
  })
  .strict();

export function decideContentApproval(
  ctx: Ctx,
  user: User,
  kind: ContentKind,
  id: string,
  input: z.input<typeof decisionSchema>,
): ContentApproval {
  requirePermission(user, 'configure');
  const v = parseInput(decisionSchema, input, 'decision');
  const a = getContentApproval(ctx, kind, id);
  if (v.updatedAt !== undefined && v.updatedAt !== a.updatedAt) {
    throw new SamError('CONFLICT', `“${a.name}” changed since you opened it. Look at it again`);
  }
  const note = v.note === undefined || v.note === '' ? null : v.note;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE ${TABLES[kind].table} SET approval_status = ?, approval_decided_by = ?,
           approval_decided_at = ?, approval_note = ?${
             kind === 'page' && v.decision === 'approved'
               ? `, approved_content = ${PAGE_CONTENT}`
               : ''
           } WHERE id = ?`,
      )
      .run(v.decision, user.id, timestamp(ctx), note, id);
    approvalEvent(ctx, a, 'marketing.approval_decided', {
      decision: v.decision,
      requestedBy: a.requestedBy,
      by: user.name,
      ...(note === null ? {} : { note }),
    });
  })();
  return getContentApproval(ctx, kind, id);
}

/**
 * An admin starting a send with another subject line (a test, or a second send) approves that
 * line with it. Anyone else can't bring in words nobody has approved.
 */
export function approveSubject(ctx: Ctx, user: User, templateId: string, subject: string): void {
  if (emailApprovalBlocker(ctx, templateId, subject) === null) return;
  requirePermission(user, 'configure');
  const { approved_subjects: old } = ctx.db
    .prepare('SELECT approved_subjects FROM email_templates WHERE id = ?')
    .get(templateId) as { approved_subjects: string | null };
  ctx.db
    .prepare('UPDATE email_templates SET approved_subjects = ? WHERE id = ?')
    .run(JSON.stringify([...(JSON.parse(old ?? '[]') as string[]), subject]), templateId);
}

/** Why SAM may not put this post up yet, or null when it may. */
export const postApprovalBlocker = (ctx: Ctx, id: string): string | null =>
  marketingApprovalOn(ctx) && getContentApproval(ctx, 'post', id).status !== 'approved'
    ? "This post needs an admin's approval before SAM puts it up"
    : null;

/** Why this email may not be sent yet, in plain words, or null when it may. */
export function emailApprovalBlocker(
  ctx: Ctx,
  templateId: string,
  /** Another subject line than the email's own. */
  subject?: string,
): string | null {
  if (!marketingApprovalOn(ctx)) return null;
  const t = ctx.db
    .prepare(
      'SELECT name, kind, subject, approval_status, approved_subjects FROM email_templates WHERE id = ?',
    )
    .get(templateId) as
    | {
        name: string;
        kind: string;
        subject: string;
        approval_status: ContentApprovalStatus | null;
        approved_subjects: string | null;
      }
    | undefined;
  if (t === undefined) throw notFound('Email template', templateId);
  if (t.kind !== 'marketing') return null;
  if (t.approval_status !== 'approved') {
    return `The email “${t.name}” needs an admin's approval before it is sent`;
  }
  if (
    subject !== undefined &&
    subject !== t.subject &&
    !(JSON.parse(t.approved_subjects ?? '[]') as string[]).includes(subject)
  ) {
    return `The subject line “${subject}” needs an admin's approval before “${t.name}” is sent with it`;
  }
  return null;
}

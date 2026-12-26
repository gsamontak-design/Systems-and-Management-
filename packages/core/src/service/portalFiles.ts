import { z } from 'zod';
import { collectSealedFile } from '../channels/chatFiles.js';
import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { publishFiles, type FileToPublish } from '../crm/fileLinks.js';
import {
  assertCanShare,
  attachFile,
  getFile,
  safeFileName,
  type RecordFile,
} from '../crm/files.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection } from '../relay/relay.js';
import { randomToken } from '../security/secrets.js';
import { getTicket } from './tickets.js';

/**
 * Files in the customer portal, both ways. The team picks which files on a contact (or on
 * their tickets) that contact can download; the relay gets each one encrypted with a secret of
 * its own, which only stands inside the customer's own encrypted page. What a customer sends
 * is checked by its contents, never opened, and kept as a file on them or their ticket.
 */
export interface PortalFile {
  id: string;
  name: string;
  sizeBytes: number;
  /** Encrypts the relay's copy, and finds it. */
  token: string;
  addedAt: string;
}
export interface PortalUpload {
  id: string;
  name: string;
  status: 'waiting' | 'ready' | 'refused';
  at: string;
}

/** Must match the relay (packages/relay/src/site.ts). */
export const MAX_PORTAL_FILES = 200;

/** Whose portal a file can be shared in: the contact it is on, or whose ticket it is on. */
function personOf(ctx: Ctx, file: RecordFile): string | null {
  if (file.recordType === 'contact') return file.recordId;
  return file.recordType === 'ticket' ? getTicket(ctx, file.recordId).contactId : null;
}

/** Shares a file in its customer's portal, or stops sharing it. */
export function sharePortalFile(
  ctx: Ctx,
  fileId: string,
  shared: boolean,
  by: string | null,
): { shared: boolean } {
  const file = getFile(ctx, fileId);
  if (!shared) {
    ctx.db.prepare('DELETE FROM portal_shares WHERE file_id = ?').run(file.id);
    return { shared };
  }
  assertCanShare(file);
  const contactId = personOf(ctx, file);
  if (contactId === null) {
    throw new SamError('VALIDATION', 'Only files on a contact or on their ticket can be shared');
  }
  const n = ctx.db.prepare('SELECT count(*) FROM portal_shares').pluck().get() as number;
  if (n >= MAX_PORTAL_FILES) {
    throw new SamError(
      'CONFLICT',
      `${String(MAX_PORTAL_FILES)} files are shared already. Stop sharing one you no longer need.`,
    );
  }
  // A ticket may have moved to someone else since: then it is shared anew, with a new secret.
  ctx.db
    .prepare('DELETE FROM portal_shares WHERE file_id = ? AND contact_id <> ?')
    .run(file.id, contactId);
  ctx.db
    .prepare(
      `INSERT INTO portal_shares (file_id, contact_id, token, shared_by, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(file_id) DO NOTHING`,
    )
    .run(file.id, contactId, randomToken(), by, timestamp(ctx));
  return { shared };
}

/** Shared files that are still their contact's own. */
const SHARED = `SELECT f.id, f.name, f.size_bytes AS sizeBytes, s.token, s.contact_id AS contactId,
    s.created_at AS addedAt
  FROM portal_shares s JOIN files f ON f.id = s.file_id LEFT JOIN tickets t ON t.id = f.ticket_id
  WHERE coalesce(f.contact_id, t.contact_id) = s.contact_id`;

/** The files a contact sees in their portal. */
export const portalFiles = (ctx: Ctx, contactId: string): PortalFile[] =>
  (
    ctx.db
      .prepare(`${SHARED} AND s.contact_id = ? ORDER BY s.created_at DESC, f.id`)
      .all(contactId) as (PortalFile & { contactId: string })[]
  ).map(({ contactId: _c, ...f }) => f);

/** Which of the files on a record are shared now. */
export function sharedFileIds(ctx: Ctx, fileIds: readonly string[]): string[] {
  return ctx.db
    .prepare(`SELECT id FROM (${SHARED}) WHERE id IN (SELECT value FROM json_each(?))`)
    .pluck()
    .all(JSON.stringify(fileIds)) as string[];
}

/** What a contact sent from their portal lately, newest first. */
export const portalUploads = (ctx: Ctx, contactId: string): PortalUpload[] =>
  ctx.db
    .prepare(
      `SELECT id, name, status, created_at AS at FROM portal_uploads
       WHERE contact_id = ? ORDER BY created_at DESC, id DESC LIMIT 20`,
    )
    .all(contactId) as PortalUpload[];

/** Sends the relay the shared files of people whose portal link works. */
export async function publishPortalFiles(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ files: number }> {
  const files = ctx.db
    .prepare(
      `SELECT x.id AS fileId, x.token, max(l.expires_at) AS expiresAt FROM (${SHARED}) x
       JOIN portal_links l ON l.contact_id = x.contactId
       WHERE l.revoked_at IS NULL AND l.expires_at > ? GROUP BY x.id ORDER BY x.id`,
    )
    .all(timestamp(ctx)) as FileToPublish[];
  const where = { path: '/portal/files', meta: 'portal_files_published' } as const;
  await publishFiles(ctx, workspace, where, files, fetchImpl);
  return { files: files.length };
}

const incoming = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().max(1000),
  size: z.number().int().min(0),
});

/** Notes that a customer's file waits on the relay. Safe to repeat. */
export function expectPortalUpload(
  ctx: Ctx,
  contactId: string,
  ticketId: string | null,
  raw: unknown,
  at: Date = ctx.now(),
): void {
  const f = parseInput(incoming, raw, 'file');
  ctx.db
    .prepare(
      `INSERT INTO portal_uploads (id, contact_id, ticket_id, relay_id, name, size_bytes, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?) ON CONFLICT(relay_id) DO NOTHING`,
    )
    .run(ctx.newId(), contactId, ticketId, f.id, safeFileName(f.name), f.size, at.toISOString());
}

/** Collects customers' files from the relay, which then forgets them, and tells the team. */
export async function collectPortalUploads(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ saved: number; refused: number }> {
  const result = { saved: 0, refused: 0 };
  if (getRelayConnection(ctx) === null) return result;
  const waiting = ctx.db
    .prepare("SELECT * FROM portal_uploads WHERE status = 'waiting' ORDER BY created_at, id")
    .all() as { id: string; contact_id: string; ticket_id: string | null; relay_id: string }[];
  for (const w of waiting) {
    const good = await collectSealedFile(
      ctx,
      `/portal/uploads/${w.relay_id}`,
      (name, bytes) => {
        const file = attachFile(ctx, workspace, {
          recordType: w.ticket_id === null ? 'contact' : 'ticket',
          recordId: w.ticket_id ?? w.contact_id,
          name,
          data: bytes.toString('base64'),
        });
        ctx.db
          .prepare(
            "UPDATE portal_uploads SET status = 'ready', name = ?, size_bytes = ?, file_id = ? WHERE id = ?",
          )
          .run(file.name, file.sizeBytes, file.id, w.id);
        recordEvent(ctx, {
          type: 'portal.file',
          contactId: w.contact_id,
          source: 'api',
          properties: {
            fileId: file.id,
            name: file.name,
            ...(w.ticket_id === null ? {} : { ticketId: w.ticket_id }),
          },
          idempotencyKey: `portal-file:${w.relay_id}`,
        });
      },
      fetchImpl,
    );
    if (good) result.saved++;
    else {
      ctx.db.prepare("UPDATE portal_uploads SET status = 'refused' WHERE id = ?").run(w.id);
      result.refused++;
    }
  }
  return result;
}

import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { getRelayConnection, oldRelay, relayPublicBaseUrl } from '../relay/relay.js';
import { randomToken, sha256 } from '../security/secrets.js';
import { getTicket } from '../service/tickets.js';
import { timestamp, type Ctx } from './context.js';
import { assertCanShare, getFile, readRecordFile } from './files.js';
import { notFound, parseInput } from './validation.js';

/**
 * Tracked documents: a file shared by a private link, with a note of each time it is opened.
 *
 * Privacy: the relay gets the file encrypted with a key made from the link's secret, and only
 * the secret's hash, so it can't read the file; it decrypts it only while handing it to
 * someone who has the link. Who opened it is not recorded beyond the time.
 */
export const FILE_LINK_INFO = 'sam-file-v1';
/** Links live at the same time. Must match the relay (packages/relay/src/site.ts). */
export const MAX_LIVE_FILE_LINKS = 50;

export interface FileLink {
  id: string;
  fileId: string;
  fileName: string;
  /** Null until the relay is connected. */
  url: string | null;
  expiresAt: string;
  turnedOffAt: string | null;
  live: boolean;
  opens: number;
  lastOpenedAt: string | null;
  createdAt: string;
}

interface LinkRow {
  id: string;
  file_id: string;
  file_name: string;
  token: string;
  token_hash: string;
  expires_at: string;
  turned_off_at: string | null;
  opens: number;
  last_opened_at: string | null;
  created_at: string;
}

const SELECT = `SELECT l.*, f.name AS file_name,
    (SELECT count(*) FROM file_link_opens o WHERE o.link_id = l.id) AS opens,
    (SELECT max(opened_at) FROM file_link_opens o WHERE o.link_id = l.id) AS last_opened_at
  FROM file_links l JOIN files f ON f.id = l.file_id`;

const isLive = (ctx: Ctx, r: LinkRow) => r.turned_off_at === null && r.expires_at > timestamp(ctx);

function fromRow(ctx: Ctx, r: LinkRow): FileLink {
  const conn = getRelayConnection(ctx);
  return {
    id: r.id,
    fileId: r.file_id,
    fileName: r.file_name,
    url: conn === null ? null : `${relayPublicBaseUrl(conn)}/d/${r.token}`,
    expiresAt: r.expires_at,
    turnedOffAt: r.turned_off_at,
    live: isLive(ctx, r),
    opens: r.opens,
    lastOpenedAt: r.last_opened_at,
    createdAt: r.created_at,
  };
}

function linkRow(ctx: Ctx, id: string): LinkRow {
  const row = ctx.db.prepare(`${SELECT} WHERE l.id = ?`).get(id) as LinkRow | undefined;
  if (row === undefined) throw notFound('Document link', id);
  return row;
}

const liveRows = (ctx: Ctx): LinkRow[] =>
  (ctx.db.prepare(`${SELECT} ORDER BY l.created_at, l.id`).all() as LinkRow[]).filter((r) =>
    isLive(ctx, r),
  );

/** Makes a private link to a file, valid for `days` (default 30). */
export function createFileLink(
  ctx: Ctx,
  fileId: string,
  options: { days?: number } = {},
): FileLink {
  const days = parseInput(z.number().int().min(1).max(365), options.days ?? 30, 'link length');
  const file = getFile(ctx, fileId);
  assertCanShare(file);
  if (liveRows(ctx).length >= MAX_LIVE_FILE_LINKS) {
    throw new SamError(
      'CONFLICT',
      `${String(MAX_LIVE_FILE_LINKS)} document links are on already. Turn off one you no longer need.`,
    );
  }
  const token = randomToken();
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO file_links (id, file_id, token, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      file.id,
      token,
      sha256(token),
      new Date(ctx.now().getTime() + days * 86_400_000).toISOString(),
      timestamp(ctx),
    );
  return fromRow(ctx, linkRow(ctx, id));
}

/** Switches a link off for good. Publish again to remove the file from the relay. */
export function turnOffFileLink(ctx: Ctx, id: string): FileLink {
  linkRow(ctx, id);
  ctx.db
    .prepare('UPDATE file_links SET turned_off_at = coalesce(turned_off_at, ?) WHERE id = ?')
    .run(timestamp(ctx), id);
  return fromRow(ctx, linkRow(ctx, id));
}

/** A file's links, newest first. */
export function listFileLinks(ctx: Ctx, fileId: string): FileLink[] {
  getFile(ctx, fileId);
  return (
    ctx.db
      .prepare(`${SELECT} WHERE l.file_id = ? ORDER BY l.created_at DESC, l.id DESC`)
      .all(fileId) as LinkRow[]
  ).map((r) => fromRow(ctx, r));
}

/** When a link was opened, newest first (at most 200). */
export function fileLinkOpens(ctx: Ctx, id: string): string[] {
  linkRow(ctx, id);
  return (
    ctx.db
      .prepare(
        'SELECT opened_at FROM file_link_opens WHERE link_id = ? ORDER BY opened_at DESC, key LIMIT 200',
      )
      .all(id) as { opened_at: string }[]
  ).map((r) => r.opened_at);
}

/**
 * Encrypts a file with a key only the link's holder can make: 12 bytes of iv, then the
 * encrypted name (as a line of JSON) and contents.
 */
export function sealFile(token: string, name: string, bytes: Buffer): Buffer {
  const key = Buffer.from(
    hkdfSync('sha256', Buffer.from(token), Buffer.alloc(0), FILE_LINK_INFO, 32),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([
    iv,
    cipher.update(`${JSON.stringify({ name })}\n`, 'utf8'),
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

const missingSchema = z.object({ missing: z.array(z.string()) });

/** A file the relay should hold, encrypted with its token. */
export interface FileToPublish {
  fileId: string;
  token: string;
  expiresAt: string;
  /** What it holds, when it is not one of the files on a record. */
  content?: { name: string; bytes: Buffer };
}

/**
 * Tells the relay which files to hold in one of its two places: it forgets every other one
 * there, and is then sent the ones it doesn't have yet. Nothing is sent until there was one.
 */
export async function publishFiles(
  ctx: Ctx,
  workspace: Workspace,
  where: { path: '/documents' | '/portal/files'; meta: string },
  files: FileToPublish[],
  fetchImpl: typeof fetch,
): Promise<void> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const was = ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(where.meta);
  if (files.length === 0 && was === undefined) return;
  const send = async (path: string, type: string, body: string | Uint8Array<ArrayBuffer>) => {
    const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}${where.path}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': type },
      body,
    });
    const answer = (await res.json().catch(() => null)) as {
      error?: { message?: string };
    } | null;
    if (res.status === 404 && where.path === '/portal/files') throw oldRelay('files');
    if (!res.ok) {
      throw new SamError(
        'CONFLICT',
        `The relay did not take the documents: ${answer?.error?.message ?? String(res.status)}`,
      );
    }
    return answer;
  };
  const answer = await send(
    '',
    'application/json',
    JSON.stringify({ links: files.map((f) => ({ id: sha256(f.token), expiresAt: f.expiresAt })) }),
  );
  // From here on the relay may hold files, so an empty list must be sent one day too.
  ctx.db
    .prepare(
      files.length === 0
        ? 'DELETE FROM workspace_meta WHERE key = ?'
        : "INSERT INTO workspace_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING",
    )
    .run(where.meta);
  const { missing } = parseInput(missingSchema, answer, 'answer from the relay');
  let problem: Error | undefined;
  for (const f of files.filter((x) => missing.includes(sha256(x.token)))) {
    try {
      let content = f.content;
      if (content === undefined) {
        const { file, bytes } = readRecordFile(ctx, workspace, f.fileId);
        content = { name: file.name, bytes };
      }
      await send(
        `/${sha256(f.token)}`,
        'application/octet-stream',
        new Uint8Array(sealFile(f.token, content.name, content.bytes)),
      );
    } catch (error) {
      problem ??= error instanceof Error ? error : new Error(String(error)); // One bad file must not hold up the others.
    }
  }
  if (problem !== undefined) throw problem;
}

/** Pictures of posts that Instagram is about to fetch (see marketing/socialPublish.ts). */
const postPictures = (ctx: Ctx): FileToPublish[] =>
  (
    ctx.db
      .prepare(
        `SELECT p.picture_token AS token, x.id, x.name, x.data FROM social_posts p
         JOIN email_pictures x ON x.id = p.picture_id WHERE p.picture_token IS NOT NULL`,
      )
      .all() as { token: string; id: string; name: string; data: Buffer }[]
  ).map((r) => ({
    fileId: r.id,
    token: r.token,
    expiresAt: new Date(ctx.now().getTime() + 86_400_000).toISOString(),
    content: { name: r.name, bytes: r.data },
  }));

/** Sends the relay the files with a live link (see publishFiles). */
export async function publishFileLinks(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ links: number }> {
  const files = [
    ...liveRows(ctx).map((r) => ({
      fileId: r.file_id,
      token: r.token,
      expiresAt: r.expires_at,
    })),
    ...postPictures(ctx),
  ];
  const where = { path: '/documents', meta: 'file_links_published' } as const;
  await publishFiles(ctx, workspace, where, files, fetchImpl);
  return { links: files.length };
}

const openSchema = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/** Saves that someone opened a shared file (from the relay). Safe to repeat with the same key. */
export function receiveFileOpen(ctx: Ctx, raw: unknown, options: { key: string; at: Date }): void {
  const v = parseInput(openSchema, raw, 'document open');
  const row = ctx.db.prepare(`${SELECT} WHERE l.token_hash = ?`).get(v.id) as LinkRow | undefined;
  if (row === undefined) throw notFound('Document link', v.id);
  const file = getFile(ctx, row.file_id);
  const at = options.at.toISOString();
  ctx.db.transaction(() => {
    const added = ctx.db
      .prepare(
        'INSERT INTO file_link_opens (key, link_id, opened_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING',
      )
      .run(options.key, row.id, at);
    if (added.changes === 0) return;
    // A ticket's file goes on its customer's timeline.
    const contactId =
      file.recordType === 'contact'
        ? file.recordId
        : file.recordType === 'ticket'
          ? getTicket(ctx, file.recordId).contactId
          : null;
    const on =
      contactId !== null
        ? { contactId }
        : file.recordType === 'company'
          ? { companyId: file.recordId }
          : file.recordType === 'deal'
            ? { dealId: file.recordId }
            : null;
    if (on === null) return;
    recordEvent(ctx, {
      type: 'document.opened',
      ...on,
      source: 'tracking',
      occurredAt: at,
      properties: { fileId: file.id, linkId: row.id, name: file.name },
      idempotencyKey: `document:${options.key}`,
    });
  })();
}

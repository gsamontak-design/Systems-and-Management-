import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import {
  eraseStored,
  fileData,
  readStoredFile,
  removeStoredFile,
  safeFileName,
  storeFile,
} from '../crm/files.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { sealFile } from '../crm/fileLinks.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { getRelayConnection, openSealed } from '../relay/relay.js';
import { fileKind } from '../util/fileKind.js';
import { getChat, type ChatMessage } from './chat.js';
import { replyAsTeam } from './chatAnswers.js';

/**
 * Pictures and PDFs in website chat, both ways. Each file is checked by its contents, never by
 * its name alone, and SAM never opens or shows one: they are only ever downloaded. A visitor's
 * file is sealed to this app and forgotten by the relay once collected; a file to a visitor is
 * encrypted with the secret in their browser.
 */
export const MAX_CHAT_FILE_BYTES = 5 * 1024 * 1024;

export interface ChatFile {
  id: string;
  messageId: string;
  name: string;
  sizeBytes: number;
  /** "waiting" until it is collected; "refused" when it wasn't a picture or PDF, or has gone. */
  status: 'waiting' | 'ready' | 'refused';
}

interface FileRow extends ChatFile {
  relayId: string | null;
  stored_as: string | null;
}

const SELECT = `SELECT f.id, f.message_id AS messageId, f.relay_id AS relayId, f.name,
    f.size_bytes AS sizeBytes, f.stored_as, f.status
  FROM chat_files f JOIN chat_messages m ON m.id = f.message_id`;

const toFile = ({ relayId: _r, stored_as: _s, ...file }: FileRow): ChatFile => file;

export function chatFiles(ctx: Ctx, chatId: string): ChatFile[] {
  return (
    ctx.db
      .prepare(`${SELECT} WHERE m.chat_id = ? ORDER BY f.created_at, f.id`)
      .all(chatId) as FileRow[]
  ).map(toFile);
}

/** Checks a file by its contents, and gives it a safe name with the right ending. */
export function checkedFile(name: string, bytes: Buffer): string {
  if (bytes.length > MAX_CHAT_FILE_BYTES) {
    throw new SamError('VALIDATION', 'The file is larger than 5 MB. Send a smaller one.');
  }
  const kind = fileKind(bytes);
  if (kind === null) {
    throw new SamError(
      'VALIDATION',
      'Only pictures (JPG, PNG, GIF, WebP) and PDF files can be sent',
    );
  }
  const safe = safeFileName(name).replace(/\.[^.]*$/, '');
  return `${safe === '' ? 'file' : safe}.${kind}`;
}

const incoming = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string(),
  size: z.number().int().min(0),
});

const inside = z.object({ name: z.string(), data: fileData });

/**
 * Fetches a file sealed to this app from the relay, hands it over once it is checked, then
 * makes the relay forget it. False when it has gone, or isn't a picture or PDF; a problem on
 * the way throws, and it is tried again later.
 */
export async function collectSealedFile(
  ctx: Ctx,
  path: string,
  save: (name: string, bytes: Buffer) => void,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const url = `${conn.url}/v1/sites/${conn.siteId}${path}`;
  const headers = { Authorization: `Bearer ${conn.pullKey}` };
  const res = await fetchImpl(url, { headers });
  if (!res.ok && res.status !== 404) {
    throw new SamError('CONFLICT', `The relay answered ${String(res.status)}`);
  }
  let good = res.ok;
  if (good) {
    try {
      const box: unknown = await res.json().catch(() => null);
      const plain: unknown = JSON.parse(openSealed(ctx, box));
      const v = parseInput(inside, plain, 'file');
      const bytes = Buffer.from(v.data, 'base64');
      save(checkedFile(v.name, bytes), bytes);
    } catch (error) {
      if (!isSamError(error)) throw error;
      good = false;
    }
  }
  await fetchImpl(url, { method: 'DELETE', headers });
  return good;
}

/** Notes that a visitor's file waits on the relay (see collectChatFiles). */
export function expectChatFile(ctx: Ctx, messageId: string, raw: unknown): void {
  const f = parseInput(incoming, raw, 'chat file');
  ctx.db
    .prepare(
      `INSERT INTO chat_files (id, message_id, relay_id, name, size_bytes, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'waiting', ?) ON CONFLICT(message_id) DO NOTHING`,
    )
    .run(ctx.newId(), messageId, f.id, safeFileName(f.name), f.size, timestamp(ctx));
}

/** Collects visitors' files from the relay, which then forgets them. */
export async function collectChatFiles(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ saved: number; refused: number }> {
  const result = { saved: 0, refused: 0 };
  const waiting = ctx.db
    .prepare(`${SELECT} WHERE f.status = 'waiting' ORDER BY f.created_at, f.id`)
    .all() as FileRow[];
  if (getRelayConnection(ctx) === null) return result;
  for (const f of waiting) {
    const good = await collectSealedFile(
      ctx,
      `/chat/files/${f.relayId ?? ''}`,
      (name, bytes) => {
        const storedAs = storeFile(workspace, bytes);
        const saved = ctx.db
          .prepare(
            "UPDATE chat_files SET status = 'ready', stored_as = ?, name = ?, size_bytes = ? WHERE id = ?",
          )
          .run(storedAs, name, bytes.length, f.id);
        // The person was erased while their file was on its way.
        if (saved.changes === 0) removeStoredFile(workspace, { stored_as: storedAs });
      },
      fetchImpl,
    );
    if (good) result.saved++;
    else {
      ctx.db.prepare("UPDATE chat_files SET status = 'refused' WHERE id = ?").run(f.id);
      result.refused++;
    }
  }
  return result;
}

const outgoing = z.object({ name: z.string().max(1000), data: fileData }).strict();

/** Sends the visitor a file. It goes out with the next pushChatReplies. */
export function sendChatFile(
  ctx: Ctx,
  workspace: Workspace,
  chatId: string,
  input: z.input<typeof outgoing>,
): ChatMessage {
  const v = parseInput(outgoing, input, 'file');
  const chat = getChat(ctx, chatId);
  if (chatSecret(ctx, chat.id) === null) {
    throw new SamError(
      'CONFLICT',
      'This chat started before files could be sent. You can send one after the visitor’s next message.',
    );
  }
  const bytes = Buffer.from(v.data, 'base64');
  const name = checkedFile(v.name, bytes);
  const storedAs = storeFile(workspace, bytes);
  try {
    return ctx.db.transaction(() => {
      const message = replyAsTeam(ctx, chat.id, `Sent a file: ${name}`);
      ctx.db
        .prepare(
          `INSERT INTO chat_files (id, message_id, name, size_bytes, stored_as, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'ready', ?)`,
        )
        .run(ctx.newId(), message.id, name, bytes.length, storedAs, timestamp(ctx));
      return message;
    })();
  } catch (error) {
    removeStoredFile(workspace, { stored_as: storedAs });
    throw error;
  }
}

function chatSecret(ctx: Ctx, chatId: string): string | null {
  const row = ctx.db.prepare('SELECT secret FROM chats WHERE id = ?').get(chatId) as {
    secret: string | null;
  };
  return row.secret;
}

/** The file that goes with a reply, encrypted for the visitor, or null when it has none. */
export function sealedReplyFile(
  ctx: Ctx,
  workspace: Workspace | undefined,
  message: { id: string; chat_id: string },
): { id: string; name: string; size: number; bytes: Uint8Array<ArrayBuffer> } | null {
  const row = ctx.db.prepare(`${SELECT} WHERE f.message_id = ?`).get(message.id) as
    FileRow | undefined;
  if (row === undefined) return null;
  const secret = chatSecret(ctx, message.chat_id);
  if (workspace === undefined || secret === null) {
    throw new SamError('CONFLICT', 'Files are sent from the SAM app');
  }
  const bytes = readStoredFile(workspace, { stored_as: row.stored_as ?? '', name: row.name });
  return {
    id: row.id,
    name: row.name,
    size: bytes.length,
    bytes: new Uint8Array(sealFile(secret, row.name, bytes)),
  };
}

/** A chat file's name and bytes, for downloading. */
export function readChatFile(
  ctx: Ctx,
  workspace: Workspace,
  id: string,
): { name: string; bytes: Buffer } {
  const row = ctx.db.prepare(`${SELECT} WHERE f.id = ?`).get(id) as FileRow | undefined;
  if (row?.stored_as == null) throw notFound('File', id);
  return {
    name: row.name,
    bytes: readStoredFile(workspace, { stored_as: row.stored_as, name: row.name }),
  };
}

const ofChats = (ctx: Ctx, chatIds: readonly string[]) =>
  ctx.db
    .prepare(`${SELECT} WHERE m.chat_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(chatIds)) as FileRow[];

/** The files of some chats with their contents (base64), for a privacy export. */
export function exportChatFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  chatIds: readonly string[],
): (ChatFile & { data: string | null })[] {
  return ofChats(ctx, chatIds).map((row) => {
    const here =
      workspace !== undefined &&
      row.stored_as !== null &&
      existsSync(workspace.path('files', row.stored_as));
    return {
      ...toFile(row),
      data: here
        ? readStoredFile(workspace, { stored_as: row.stored_as ?? '', name: row.name }).toString(
            'base64',
          )
        : null,
    };
  });
}

/** Where the files of some chats are kept, to remove them once the chats are gone. */
export const storedChatFiles = (ctx: Ctx, chatIds: readonly string[]): { stored_as: string }[] =>
  ofChats(ctx, chatIds).flatMap((r) => (r.stored_as === null ? [] : [{ stored_as: r.stored_as }]));

/**
 * What deletes the files' bytes once the chats are erased (their rows go with the chats). Like
 * eraseFiles, it refuses outside the SAM app when there are any.
 */
export function eraseChatFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  chatIds: readonly string[],
): () => void {
  const rows = storedChatFiles(ctx, chatIds);
  if (rows.length === 0) return () => undefined;
  if (workspace === undefined) {
    throw new SamError('CONFLICT', 'This person has files. Erase them from the SAM app.');
  }
  return () => {
    eraseStored(workspace, rows);
  };
}

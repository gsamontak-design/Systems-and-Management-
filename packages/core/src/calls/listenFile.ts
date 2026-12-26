import { copyFile, rm } from 'node:fs/promises';
import { extname } from 'node:path';
import { summarizeTalk } from '../ai/helpers.js';
import type { ChatModel } from '../ai/model.js';
import { queueChange } from '../ai/pending.js';
import { hidePrivate } from '../ai/private.js';
import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { getFile, mediaKind, recordFilePath, type RecordFile } from '../crm/files.js';
import { isSamError, SamError } from '../errors.js';
import { businessDate, businessToday } from '../revenue/documents.js';
import { getTicket } from '../service/tickets.js';
import type { User } from '../team/users.js';
import { splitText } from '../util/splitText.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { spokenLanguage, type Listener } from './listen.js';
import { MAX_LISTEN_SECONDS, type Still } from './media.js';
import { factsIn, MAX_PIECES, PIECE, tasksIn } from './readNote.js';

/**
 * What was said and seen in a sound or video file on a record, written down on this Mac. The
 * AI then sums it up and proposes tasks; nothing is added before a person says yes.
 */
export interface FileListen {
  fileId: string;
  transcript: string;
  seen: Still[];
  summary: string | null;
  /** What to check, in plain words. */
  warning: string | null;
  language: string;
  seconds: number;
  createdAt: string;
}

const MAX_TEXT = 200_000;

export function getFileListen(ctx: Ctx, fileId: string): FileListen | null {
  const row = ctx.db
    .prepare(
      `SELECT file_id AS fileId, transcript, seen, summary, warning, language, seconds,
         created_at AS createdAt FROM file_listens WHERE file_id = ?`,
    )
    .get(fileId) as (Omit<FileListen, 'seen'> & { seen: string }) | undefined;
  return row === undefined ? null : { ...row, seen: JSON.parse(row.seen) as Still[] };
}

export function deleteFileListen(ctx: Ctx, fileId: string): void {
  getFile(ctx, fileId);
  ctx.db.prepare('DELETE FROM file_listens WHERE file_id = ?').run(fileId);
}

/** Everything the file says, for the AI and for facts to be found in. */
export const listenText = (l: FileListen): string =>
  [
    l.transcript,
    ...l.seen.flatMap((s) => [
      ...(s.words.length === 0 ? [] : [`Words on the picture: ${s.words.join(' ')}.`]),
      ...(s.things.length === 0 ? [] : [`On the picture: ${s.things.join(', ')}.`]),
    ]),
  ]
    .filter((t) => t !== '')
    .join('\n');

const checkStopped = (signal: AbortSignal | undefined) => {
  if (signal?.aborted === true) throw new SamError('CONFLICT', 'Stopped.');
};

/** Writes a sound or video file down and keeps the text with it. Can take minutes. */
export async function writeDownFile(
  ctx: Ctx,
  deps: { workspace: Workspace; listener: Listener },
  fileId: string,
  options: { language?: string; signal?: AbortSignal; maxSeconds?: number } = {},
): Promise<FileListen> {
  const { workspace, listener } = deps;
  const { signal, maxSeconds = MAX_LISTEN_SECONDS } = options;
  const file = getFile(ctx, fileId);
  const kind = mediaKind(file.name);
  if (kind === null) {
    throw new SamError('VALIDATION', 'SAM can listen to M4A, MP3, WAV, MP4 and MOV files');
  }
  const language = await spokenLanguage(listener, options.language);
  if (listener.media === undefined) {
    throw new SamError('CONFLICT', 'This copy of SAM can’t listen to files');
  }
  // The Mac's own programs go by the ending of the name, which stored files don't have.
  const own = workspace.path('files', `.listen-${ctx.newId()}`);
  const path = own + extname(file.name).toLowerCase();
  const sound = `${own}-sound.m4a`;
  try {
    try {
      await copyFile(recordFilePath(ctx, workspace, fileId), path);
    } catch (cause) {
      throw new SamError('NOT_FOUND', `The file "${file.name}" is missing`, { cause });
    }
    const looked = await listener.media.look(path, signal);
    checkStopped(signal);
    if (looked.seconds > maxSeconds) {
      throw new SamError(
        'VALIDATION',
        `That is longer than ${String(maxSeconds / 60)} minutes. Cut it into shorter parts first.`,
      );
    }
    const seen = looked.stills.filter((s) => s.words.length > 0 || s.things.length > 0);
    let transcript = '';
    let warning: string | null = null;
    if (looked.sound) {
      try {
        if (kind === 'video') await listener.media.soundOf(path, sound, signal);
        checkStopped(signal);
        const words = await listener.write(kind === 'video' ? sound : path, language, signal);
        transcript = words.trim().slice(0, MAX_TEXT);
      } catch (error) {
        checkStopped(signal);
        // A film without speech still has its pictures.
        if (!isSamError(error) || seen.length === 0) throw error;
        warning = error.message;
      }
    } else if (seen.length === 0) {
      throw new SamError('CONFLICT', 'There is no sound in that file, and nothing SAM can read');
    } else warning = 'This video has no sound.';
    checkStopped(signal);
    // Someone may have deleted the file in the meantime.
    getFile(ctx, fileId);
    ctx.db
      .prepare(
        `INSERT INTO file_listens (file_id, transcript, seen, warning, language, seconds, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (file_id) DO UPDATE SET transcript = excluded.transcript, seen = excluded.seen,
           summary = NULL, warning = excluded.warning, language = excluded.language,
           seconds = excluded.seconds, created_at = excluded.created_at`,
      )
      .run(
        fileId,
        transcript,
        JSON.stringify(seen),
        warning,
        language,
        Math.round(looked.seconds),
        timestamp(ctx),
      );
    const saved = getFileListen(ctx, fileId);
    if (saved === null) throw new SamError('NOT_FOUND', 'That file is gone');
    return saved;
  } finally {
    await rm(path, { force: true });
    await rm(sound, { force: true });
  }
}

/** The contact a task from this file is for, when the record has one. */
function contactOf(ctx: Ctx, file: RecordFile): string | null {
  if (file.recordType === 'contact') return file.recordId;
  if (file.recordType === 'deal') return getDeal(ctx, file.recordId).contactId;
  return file.recordType === 'ticket' ? getTicket(ctx, file.recordId).contactId : null;
}

/** The local AI sums the text up and proposes tasks, each only when its sentence is there. */
export async function sumUpFile(
  ctx: Ctx,
  deps: { model: ChatModel; registry: ActionRegistry; user?: User; signal?: AbortSignal },
  fileId: string,
): Promise<{ proposed: number }> {
  const heard = getFileListen(ctx, fileId);
  if (heard === null) throw new SamError('CONFLICT', 'Listen to the file first');
  const source = hidePrivate(ctx, listenText(heard));
  const pieces = splitText(source, PIECE).slice(0, MAX_PIECES);
  const { text, warnings } = await summarizeTalk(ctx, deps.model, 'recording', pieces);
  const facts = [];
  for (const piece of pieces) {
    checkStopped(deps.signal);
    facts.push(await factsIn(deps.model, 'recording', piece));
  }
  checkStopped(deps.signal);
  // Someone may have deleted the file in the meantime.
  const file = getFile(ctx, fileId);
  ctx.db
    .prepare('UPDATE file_listens SET summary = ?, warning = ? WHERE file_id = ?')
    .run(text, [heard.warning, ...warnings].filter(Boolean).join(' ') || null, fileId);
  const contact = contactOf(ctx, file);
  // "Friday" is the one after the day the file came in.
  const tasks = tasksIn(source, facts, businessDate(ctx, new Date(file.createdAt)));
  for (const { title, due } of tasks) {
    const days =
      due === null ? null : (Date.parse(due) - Date.parse(businessToday(ctx))) / 86_400_000;
    queueChange(ctx, deps.registry, {
      tool: 'create_task',
      args: {
        title,
        ...(contact === null ? {} : { contact }),
        // A day that is past already means now.
        ...(days === null || days > 365 ? {} : { dueInDays: Math.max(0, days) }),
      },
      requestedBy: 'SAM, from a recording',
      user: deps.user ?? null,
    });
  }
  return { proposed: tasks.length };
}

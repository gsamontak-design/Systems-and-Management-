import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { eraseStored, readStoredFile, safeFileName, storeFile } from '../crm/files.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import type { Listener } from './listen.js';

/**
 * Notes from calls, meetings and visits: a recording that is written down on this computer, or
 * text someone typed. What the AI makes of the text is in readNote.ts; it only ever proposes.
 */
export const NOTE_KINDS = ['call', 'meeting', 'visit'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
/** About three hours as SAM records it, and over an hour from most phones. */
export const MAX_SOUND_BYTES = 45 * 1024 * 1024;
const MAX_TEXT = 200_000;

export interface CallNote {
  id: string;
  kind: NoteKind;
  title: string;
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
  /** What was said, or null while it is only a recording. */
  transcript: string | null;
  /** The AI's summary, or null before it has read the text. */
  summary: string | null;
  /** What to check in the summary, in plain words. */
  warning: string | null;
  language: string | null;
  sound: { name: string; sizeBytes: number; keep: boolean } | null;
  happenedAt: string;
  createdBy: string | null;
  createdByName: string | null;
  contactName: string | null;
  companyName: string | null;
  dealName: string | null;
  createdAt: string;
  updatedAt: string;
}

type Row = Omit<CallNote, 'sound'> & {
  soundName: string | null;
  sizeBytes: number | null;
  keep: number | null;
};

const SELECT = `SELECT n.id, n.kind, n.title, n.contact_id AS contactId, n.company_id AS companyId,
    n.deal_id AS dealId, n.transcript, n.summary, n.warning, n.language,
    n.happened_at AS happenedAt, n.created_by AS createdBy, u.name AS createdByName,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
      c.email, c.phone) AS contactName,
    o.name AS companyName, d.name AS dealName,
    n.created_at AS createdAt, n.updated_at AS updatedAt,
    s.name AS soundName, s.size_bytes AS sizeBytes, s.keep
  FROM call_notes n LEFT JOIN call_sounds s ON s.note_id = n.id
    LEFT JOIN users u ON u.id = n.created_by LEFT JOIN contacts c ON c.id = n.contact_id
    LEFT JOIN companies o ON o.id = n.company_id LEFT JOIN deals d ON d.id = n.deal_id`;

const fromRow = ({ soundName, sizeBytes, keep, ...n }: Row): CallNote => ({
  ...n,
  sound:
    soundName === null ? null : { name: soundName, sizeBytes: sizeBytes ?? 0, keep: keep === 1 },
});

export function getCallNote(ctx: Ctx, id: string): CallNote {
  const row = ctx.db.prepare(`${SELECT} WHERE n.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Call note', id);
  return fromRow(row);
}

const links = {
  contactId: z.string().min(1).nullish(),
  companyId: z.string().min(1).nullish(),
  dealId: z.string().min(1).nullish(),
};
const listSchema = z.object(links).strict();

/** The newest notes, of everyone or of one contact, company or deal. */
export function listCallNotes(ctx: Ctx, about: z.input<typeof listSchema> = {}): CallNote[] {
  const v = parseInput(listSchema, about, 'call note list');
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE (@contactId IS NULL OR n.contact_id = @contactId)
           AND (@companyId IS NULL OR n.company_id = @companyId)
           AND (@dealId IS NULL OR n.deal_id = @dealId)
         ORDER BY n.happened_at DESC, n.id DESC LIMIT 200`,
      )
      .all({
        contactId: v.contactId ?? null,
        companyId: v.companyId ?? null,
        dealId: v.dealId ?? null,
      }) as Row[]
  ).map(fromRow);
}

const text = z.string().trim().max(MAX_TEXT, 'is too long');
const addSchema = z
  .object({
    kind: z.enum(NOTE_KINDS),
    title: z.string().trim().max(200).optional(),
    ...links,
    happenedAt: z.iso.datetime({ offset: true }).optional(),
    transcript: text.optional(),
    /** A recording, base64 encoded. */
    sound: z
      .object({ name: z.string().max(1000), data: z.string().min(1) })
      .strict()
      .optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/)
      .optional(),
    /** Left out, a recording is deleted as soon as it is written down. */
    keepSound: z.boolean().optional(),
  })
  .strict()
  .refine((v) => (v.transcript ?? '') !== '' || v.sound !== undefined, {
    error: 'record something, choose a recording or type what was said',
  });
export type CallNoteInput = z.input<typeof addSchema>;

const TITLES: Record<NoteKind, string> = { call: 'Call', meeting: 'Meeting', visit: 'Visit' };

interface Links {
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
}

/** Checks the links, and fills in the company and contact a deal or contact brings along. */
function fullLinks(ctx: Ctx, v: { [K in keyof Links]?: string | null | undefined }): Links {
  const deal = v.dealId == null ? null : getDeal(ctx, v.dealId);
  const contactId = v.contactId ?? deal?.contactId ?? null;
  const contact = contactId === null ? null : getContact(ctx, contactId);
  const companyId = v.companyId ?? deal?.companyId ?? contact?.companyId ?? null;
  if (companyId !== null) getCompany(ctx, companyId);
  return { contactId, companyId, dealId: deal?.id ?? null };
}

/** Puts the call on the timelines of who it was with, once it is known who that is. */
function onTimeline(ctx: Ctx, id: string): void {
  const n = getCallNote(ctx, id);
  const nobody = n.contactId === null && n.companyId === null && n.dealId === null;
  const { event_id: eventId } = ctx.db
    .prepare('SELECT event_id FROM call_notes WHERE id = ?')
    .get(id) as { event_id: string | null };
  if (eventId !== null) {
    ctx.db
      .prepare(
        'UPDATE events SET contact_id = ?, company_id = ?, deal_id = ?, anonymous_id = ? WHERE id = ?',
      )
      .run(n.contactId, n.companyId, n.dealId, nobody ? `call:${id}` : null, eventId);
    return;
  }
  if (nobody) return;
  // Shaped as crm/logging.ts writes it, so it counts as a call or meeting everywhere.
  const event = recordEvent(ctx, {
    type: n.kind === 'call' ? 'call.logged' : 'meeting.logged',
    ...(n.contactId === null ? {} : { contactId: n.contactId }),
    ...(n.companyId === null ? {} : { companyId: n.companyId }),
    ...(n.dealId === null ? {} : { dealId: n.dealId }),
    source: 'user',
    occurredAt: n.happenedAt,
    properties: {
      outcome: n.kind === 'call' ? 'connected' : 'completed',
      by: n.createdByName,
      byId: n.createdBy,
      callNoteId: n.id,
    },
  });
  ctx.db.prepare('UPDATE call_notes SET event_id = ? WHERE id = ?').run(event.id, id);
}

/** Saves a recording or typed text as a new note. */
export function addCallNote(
  ctx: Ctx,
  workspace: Workspace | undefined,
  input: CallNoteInput,
  /** The line about this very call that is on the timeline already. */
  eventId?: string,
): CallNote {
  const v = parseInput(addSchema, input, 'call note');
  if (v.happenedAt !== undefined && new Date(v.happenedAt).getTime() > ctx.now().getTime() + 60_000)
    throw new SamError('VALIDATION', 'Add a call or meeting after it happens');
  const about = fullLinks(ctx, v);
  const id = ctx.newId();
  const at = timestamp(ctx);
  let sound: { name: string; stored_as: string; size: number } | null = null;
  if (v.sound !== undefined) {
    if (workspace === undefined) {
      throw new SamError('CONFLICT', 'Recordings can only be added in the SAM app');
    }
    const bytes = Buffer.from(v.sound.data, 'base64');
    if (bytes.length === 0) throw new SamError('VALIDATION', 'The recording is empty');
    if (bytes.length > MAX_SOUND_BYTES) {
      throw new SamError('VALIDATION', 'The recording is larger than 45 MB. Add it in parts.');
    }
    sound = {
      name: safeFileName(v.sound.name),
      stored_as: storeFile(workspace, bytes),
      size: bytes.length,
    };
  }
  try {
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO call_notes (id, kind, title, contact_id, company_id, deal_id, transcript,
             language, happened_at, created_by, created_at, updated_at, event_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          v.kind,
          v.title === undefined || v.title === '' ? TITLES[v.kind] : v.title,
          about.contactId,
          about.companyId,
          about.dealId,
          v.transcript === undefined || v.transcript === '' ? null : v.transcript,
          v.language ?? null,
          v.happenedAt === undefined ? at : new Date(v.happenedAt).toISOString(),
          ctx.actor?.kind === 'user' ? ctx.actor.id : null,
          at,
          at,
          eventId ?? null,
        );
      if (sound !== null) {
        ctx.db
          .prepare(
            'INSERT INTO call_sounds (note_id, name, stored_as, size_bytes, keep) VALUES (?, ?, ?, ?, ?)',
          )
          .run(id, sound.name, sound.stored_as, sound.size, v.keepSound === true ? 1 : 0);
      }
      onTimeline(ctx, id);
    })();
  } catch (error) {
    if (sound !== null && workspace !== undefined) eraseStored(workspace, [sound]);
    throw error;
  }
  return getCallNote(ctx, id);
}

const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    kind: z.enum(NOTE_KINDS),
    transcript: text.min(1),
    ...links,
  })
  .partial()
  .strict();

/** Changes the title, the text or who it was with. New text has to be read by the AI again. */
export function updateCallNote(ctx: Ctx, id: string, patch: z.input<typeof patchSchema>): CallNote {
  const v = parseInput(patchSchema, patch, 'call note change');
  const n = getCallNote(ctx, id);
  const relinked = v.contactId !== undefined || v.companyId !== undefined || v.dealId !== undefined;
  const about = relinked
    ? fullLinks(ctx, {
        contactId: v.contactId === undefined ? n.contactId : v.contactId,
        // Another contact brings their own company along.
        companyId: v.companyId === undefined && v.contactId == null ? n.companyId : v.companyId,
        dealId: v.dealId === undefined ? n.dealId : v.dealId,
      })
    : n;
  const reread = v.transcript !== undefined && v.transcript !== n.transcript;
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE call_notes SET title = ?, kind = ?, transcript = ?, contact_id = ?, company_id = ?,
           deal_id = ?, summary = ?, warning = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        v.title ?? n.title,
        v.kind ?? n.kind,
        v.transcript ?? n.transcript,
        about.contactId,
        about.companyId,
        about.dealId,
        reread ? null : n.summary,
        reread ? null : n.warning,
        timestamp(ctx),
        id,
      );
    if (relinked) onTimeline(ctx, id);
  })();
  return getCallNote(ctx, id);
}

interface Sound {
  name: string;
  stored_as: string;
  keep: number;
}
const soundOf = (ctx: Ctx, noteId: string) =>
  ctx.db.prepare('SELECT name, stored_as, keep FROM call_sounds WHERE note_id = ?').get(noteId) as
    Sound | undefined;

function needSound(ctx: Ctx, noteId: string): Sound {
  getCallNote(ctx, noteId);
  const sound = soundOf(ctx, noteId);
  if (sound === undefined) throw new SamError('NOT_FOUND', 'There is no recording any more');
  return sound;
}

/** Deletes the recording for good, also the copies kept for backups. The text stays. */
export function deleteCallSound(ctx: Ctx, workspace: Workspace, noteId: string): CallNote {
  const sound = needSound(ctx, noteId);
  ctx.db.prepare('DELETE FROM call_sounds WHERE note_id = ?').run(noteId);
  eraseStored(workspace, [sound]);
  return getCallNote(ctx, noteId);
}

export function readCallSound(
  ctx: Ctx,
  workspace: Workspace,
  noteId: string,
): { name: string; bytes: Buffer } {
  const sound = needSound(ctx, noteId);
  return { name: sound.name, bytes: readStoredFile(workspace, sound) };
}

const writing = new Set<string>();

/** Writes the recording down, then deletes it unless the person chose to keep it. */
export async function writeDownCall(
  ctx: Ctx,
  workspace: Workspace,
  listener: Listener,
  noteId: string,
  language?: string,
): Promise<CallNote> {
  const sound = needSound(ctx, noteId);
  const wanted =
    language ?? getCallNote(ctx, noteId).language ?? (await listener.status()).best ?? 'en_US';
  if (writing.has(noteId)) throw new SamError('CONFLICT', 'SAM is writing it down already');
  writing.add(noteId);
  try {
    const words = await listener.write(workspace.path('files', sound.stored_as), wanted);
    // Someone may have deleted the note in the meantime.
    getCallNote(ctx, noteId);
    ctx.db
      .prepare(
        `UPDATE call_notes SET transcript = ?, language = ?, summary = NULL, warning = NULL,
           updated_at = ? WHERE id = ?`,
      )
      .run(words.trim().slice(0, MAX_TEXT), wanted, timestamp(ctx), noteId);
  } finally {
    writing.delete(noteId);
  }
  return sound.keep === 1 || soundOf(ctx, noteId) === undefined
    ? getCallNote(ctx, noteId)
    : deleteCallSound(ctx, workspace, noteId);
}

/** Takes the words of some notes out of the changes asked for because of them, and the log. */
function forgetChanges(ctx: Ctx, where: string, id: string): void {
  const changes = `SELECT change_id FROM ai_suggestions WHERE ${where}`;
  ctx.db
    .prepare(
      `UPDATE audit_log SET details = '{"erased":true}'
       WHERE object_type = 'pending_change' AND object_id IN (${changes})`,
    )
    .run(id);
  ctx.db.prepare(`DELETE FROM pending_changes WHERE id IN (${changes})`).run(id);
}

/** Deletes a note with its recording and the changes that still wait because of it. */
export function deleteCallNote(ctx: Ctx, workspace: Workspace | undefined, id: string): void {
  getCallNote(ctx, id);
  const sound = soundOf(ctx, id);
  if (sound !== undefined && workspace === undefined) {
    throw new SamError('CONFLICT', 'This note has a recording. Delete it in the SAM app.');
  }
  ctx.db.transaction(() => {
    forgetChanges(ctx, 'note_id = ?', id);
    ctx.db.prepare('DELETE FROM call_notes WHERE id = ?').run(id);
  })();
  if (sound !== undefined && workspace !== undefined) eraseStored(workspace, [sound]);
}

/** Everything written down about one person, for a privacy export. */
export const exportCallNotes = (ctx: Ctx, contactId: string): CallNote[] =>
  listCallNotes(ctx, { contactId });

/**
 * Erases a person's notes and what was proposed because of them. Returns what deletes the
 * recordings' bytes once the rest is done.
 */
export function eraseCallNotes(
  ctx: Ctx,
  workspace: Workspace | undefined,
  contactId: string,
): () => void {
  const sounds = ctx.db
    .prepare(
      `SELECT s.name, s.stored_as FROM call_sounds s JOIN call_notes n ON n.id = s.note_id
       WHERE n.contact_id = ?`,
    )
    .all(contactId) as Sound[];
  if (sounds.length > 0 && workspace === undefined) {
    throw new SamError('CONFLICT', 'This person has recordings. Erase them from the SAM app.');
  }
  forgetChanges(ctx, 'contact_id = ?', contactId);
  const notes = ctx.db
    .prepare('SELECT id FROM call_notes WHERE contact_id = ?')
    .pluck()
    .all(contactId) as string[];
  for (const id of notes) forgetChanges(ctx, 'note_id = ?', id);
  ctx.db.prepare('DELETE FROM call_notes WHERE contact_id = ?').run(contactId);
  return () => {
    if (workspace !== undefined) eraseStored(workspace, sounds);
  };
}

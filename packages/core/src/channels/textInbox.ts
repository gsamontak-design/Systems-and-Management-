import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { createContact, getContact, updateContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { createFileLink, publishFileLinks } from '../crm/fileLinks.js';
import {
  attachFile,
  eraseStored,
  fileData,
  readStoredFile,
  removeStoredFile,
  storeFile,
} from '../crm/files.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { fileKind } from '../util/fileKind.js';
import { checkedFile } from './chatFiles.js';
import { suppressionReason } from './consent.js';
import type { Message } from './email.js';
import { MAX_TEXT, receiveSms, sendSms, type SmsTransport } from './sms.js';
import { giveTextToAi, handOverText, queueText } from './textAnswers.js';
import {
  arrived,
  conversationRow,
  insertMessage,
  mailFromRow,
  startConversation,
  type MailConversation,
} from './teamInbox.js';

/**
 * Texts and WhatsApp messages in the team inbox: one conversation for each person and
 * channel, next to the emails, with the same owners, notes and tickets. Pictures people send
 * are fetched from the provider, checked by their contents and kept like other files.
 */
type Via = 'sms' | 'whatsapp';

const CURSOR = 'texts_inbox_cursor';
const DAY = 86_400_000;
/** WhatsApp lets a business write freely for a day after the customer's last message. */
const WHATSAPP_WINDOW = DAY;
const NAMES = { sms: 'Text messages', whatsapp: 'WhatsApp' } as const;

/** Their conversation on a channel; a new one once the last one became a ticket that closed. */
function conversationFor(ctx: Ctx, contactId: string, via: Via, at: string): string {
  const found = ctx.db
    .prepare(
      `SELECT c.id FROM mail_conversations c LEFT JOIN tickets t ON t.id = c.ticket_id
       WHERE c.contact_id = ? AND c.channel = ? AND (t.id IS NULL OR t.status <> 'closed')
       ORDER BY c.last_message_at DESC, c.id DESC LIMIT 1`,
    )
    .pluck()
    .get(contactId, via) as string | undefined;
  return (
    found ??
    startConversation(ctx, {
      contactId,
      channel: via,
      subject: NAMES[via],
      mailboxId: null,
      assigneeId: null,
      at,
    })
  );
}

/** Puts a text SAM sent (from their page, an automation or a campaign) in the conversation. */
export function noteSentText(ctx: Ctx, m: Message): void {
  if (m.status !== 'sent' || m.contactId === null) return;
  const via = viaOf(ctx, m.id);
  const messageId = `msg:${m.id}`;
  if (
    ctx.db.prepare('SELECT 1 FROM mail_messages WHERE message_id = ?').get(messageId) !== undefined
  ) {
    return;
  }
  const at = m.sentAt ?? m.createdAt;
  const id = conversationFor(ctx, m.contactId, via, at);
  insertMessage(ctx, {
    id: ctx.newId(),
    conversationId: id,
    kind: 'out',
    messageId,
    from: '',
    to: [m.toAddress],
    body: m.subject ?? '',
    author: ctx.actor?.kind === 'user' ? ctx.actor.name : null,
    at,
  });
  touch(ctx, id, at);
}

const touch = (ctx: Ctx, id: string, at: string) =>
  ctx.db
    .prepare('UPDATE mail_conversations SET last_message_at = max(last_message_at, ?) WHERE id = ?')
    .run(at, id);

const viaOf = (ctx: Ctx, messageId: string): Via =>
  ctx.db.prepare('SELECT via FROM messages WHERE id = ?').pluck().get(messageId) === 'whatsapp'
    ? 'whatsapp'
    : 'sms';

/** The last text they got in the month before, so whoever reads the answer knows the question. */
function lastSent(ctx: Ctx, contactId: string, via: Via, at: string): Message | null {
  const row = ctx.db
    .prepare(
      `SELECT id, to_address AS toAddress, subject, sent_at AS sentAt, created_at AS createdAt
       FROM messages WHERE contact_id = ? AND channel = 'sms' AND coalesce(via, 'sms') = ?
         AND status = 'sent' AND sent_at BETWEEN ? AND ? ORDER BY sent_at DESC, id DESC LIMIT 1`,
    )
    .get(contactId, via, new Date(new Date(at).getTime() - 30 * DAY).toISOString(), at) as
    Pick<Message, 'id' | 'toAddress' | 'subject' | 'sentAt' | 'createdAt'> | undefined;
  return row === undefined ? null : ({ ...row, contactId, status: 'sent' } as Message);
}

interface Received {
  row: number;
  contact_id: string;
  type: string;
  occurred_at: string;
  idempotency_key: string;
  properties: string;
}

/**
 * Puts the texts that came in since the last time in the inbox. The first time, the texts of
 * the last 90 days go in as read and done, so nobody has to work through old ones.
 */
export function takeTextsIn(ctx: Ctx): number {
  const cursor = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .pluck()
    .get(CURSOR) as string | undefined;
  const from = cursor === undefined ? new Date(ctx.now().getTime() - 90 * DAY).toISOString() : '';
  return ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare(
        `SELECT rowid AS row, contact_id, type, occurred_at, idempotency_key, properties FROM events
         WHERE rowid > ? AND occurred_at >= ? AND type IN ('sms.received', 'whatsapp.received')
           AND contact_id IS NOT NULL AND idempotency_key IS NOT NULL ORDER BY rowid`,
      )
      .all(Number(cursor ?? 0), from) as Received[];
    const taken = rows.filter((r) => takeOne(ctx, r, cursor !== undefined)).length;
    const last =
      rows.at(-1)?.row ??
      (cursor === undefined
        ? ((ctx.db.prepare('SELECT max(rowid) FROM events').pluck().get() as number | null) ?? 0)
        : null);
    if (last !== null) {
      ctx.db
        .prepare(
          'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(CURSOR, String(last));
    }
    return taken;
  })();
}

function takeOne(ctx: Ctx, r: Received, fresh: boolean): boolean {
  const key = r.idempotency_key;
  if (ctx.db.prepare('SELECT 1 FROM mail_messages WHERE message_id = ?').get(key) !== undefined) {
    return false;
  }
  const p = JSON.parse(r.properties) as { text?: string; media?: string[]; handled?: boolean };
  const via = r.type === 'whatsapp.received' ? 'whatsapp' : 'sms';
  const at = r.occurred_at;
  const before = lastSent(ctx, r.contact_id, via, at);
  if (before !== null) noteSentText(ctx, before);
  const id = conversationFor(ctx, r.contact_id, via, at);
  const messageId = ctx.newId();
  const text = p.text ?? '';
  insertMessage(ctx, {
    id: messageId,
    conversationId: id,
    kind: 'in',
    messageId: key,
    from: getContact(ctx, r.contact_id).phone ?? '',
    body: text,
    author: null,
    at,
  });
  for (const [i, url] of (p.media ?? []).entries()) {
    ctx.db
      .prepare(
        `INSERT INTO text_files (id, message_id, media_url, name, status, created_at)
         VALUES (?, ?, ?, ?, 'waiting', ?)`,
      )
      .run(ctx.newId(), messageId, url, `picture-${String(i + 1)}`, at);
  }
  touch(ctx, id, at);
  // STOP, START and answers to the age question were dealt with: nobody has to answer them.
  if (fresh && p.handled !== true) {
    arrived(ctx, id, key, text === '' ? 'Sent a picture' : text, at);
    queueText(ctx, { conversationId: id, messageId, via, text, at });
  }
  return true;
}

export interface TextFile {
  id: string;
  messageId: string;
  name: string;
  sizeBytes: number;
  status: 'waiting' | 'ready' | 'refused';
}
interface FileRow extends TextFile {
  media_url: string | null;
  stored_as: string | null;
}

const FILES = `SELECT f.id, f.message_id AS messageId, f.name, f.size_bytes AS sizeBytes, f.status,
    f.media_url, f.stored_as FROM text_files f JOIN mail_messages m ON m.id = f.message_id`;
const toFile = ({ media_url: _m, stored_as: _s, ...f }: FileRow): TextFile => f;

/** The pictures of a conversation. */
export function textFiles(ctx: Ctx, conversationId: string): TextFile[] {
  return (
    ctx.db
      .prepare(`${FILES} WHERE m.conversation_id = ? ORDER BY f.created_at, f.id`)
      .all(conversationId) as FileRow[]
  ).map(toFile);
}

/**
 * Fetches the pictures people sent from the provider. One that isn't a picture or PDF, is
 * larger than 5 MB or has gone is refused; a problem on the way is tried again next time.
 */
export async function collectTextFiles(
  ctx: Ctx,
  workspace: Workspace,
  transport: SmsTransport,
): Promise<{ saved: number; refused: number }> {
  const result = { saved: 0, refused: 0 };
  if (transport.media === undefined) return result;
  const waiting = ctx.db
    .prepare(`${FILES} WHERE f.status = 'waiting' ORDER BY f.created_at, f.id LIMIT 20`)
    .all() as FileRow[];
  for (const f of waiting) {
    const bytes = await transport.media(f.media_url ?? '');
    let name: string | null = null;
    try {
      name = bytes === null ? null : checkedFile(f.name, bytes);
    } catch (error) {
      if (!isSamError(error)) throw error;
    }
    if (bytes === null || name === null) {
      ctx.db.prepare("UPDATE text_files SET status = 'refused' WHERE id = ?").run(f.id);
      result.refused++;
      continue;
    }
    const storedAs = storeFile(workspace, bytes);
    const saved = ctx.db
      .prepare(
        "UPDATE text_files SET status = 'ready', stored_as = ?, name = ?, size_bytes = ?, media_url = NULL WHERE id = ?",
      )
      .run(storedAs, name, bytes.length, f.id);
    // The person was erased while their picture was on its way.
    if (saved.changes === 0) removeStoredFile(workspace, { stored_as: storedAs });
    else result.saved++;
  }
  return result;
}

/** A picture's name and bytes, for downloading. */
export function readTextFile(
  ctx: Ctx,
  workspace: Workspace,
  id: string,
): { name: string; bytes: Buffer } {
  const row = ctx.db.prepare(`${FILES} WHERE f.id = ?`).get(id) as FileRow | undefined;
  if (row?.stored_as == null) throw notFound('File', id);
  return {
    name: row.name,
    bytes: readStoredFile(workspace, { stored_as: row.stored_as, name: row.name }),
  };
}

const ofPerson = (ctx: Ctx, contactId: string) =>
  ctx.db
    .prepare(
      `${FILES} JOIN mail_conversations c ON c.id = m.conversation_id WHERE c.contact_id = ?`,
    )
    .all(contactId) as FileRow[];

/** Someone's pictures with their contents (base64), for a privacy export. */
export function exportTextFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  contactId: string,
): (TextFile & { data: string | null })[] {
  return ofPerson(ctx, contactId).map((row) => {
    const at = row.stored_as;
    const here = workspace !== undefined && at !== null && existsSync(workspace.path('files', at));
    return {
      ...toFile(row),
      data: here
        ? readStoredFile(workspace, { stored_as: at, name: row.name }).toString('base64')
        : null,
    };
  });
}

/** What deletes the pictures' bytes once their person is erased (see eraseChatFiles). */
export function eraseTextFiles(
  ctx: Ctx,
  workspace: Workspace | undefined,
  contactId: string,
): () => void {
  const rows = ofPerson(ctx, contactId).flatMap((r) =>
    r.stored_as === null ? [] : [{ stored_as: r.stored_as }],
  );
  if (rows.length === 0) return () => undefined;
  if (workspace === undefined) {
    throw new SamError('CONFLICT', 'This person has files. Erase them from the SAM app.');
  }
  return () => {
    eraseStored(workspace, rows);
  };
}

/** Until when WhatsApp lets us write freely, or null when an approved template is needed. */
export function whatsappOpenUntil(ctx: Ctx, conversationId: string): string | null {
  const last = ctx.db
    .prepare("SELECT max(created_at) FROM mail_messages WHERE conversation_id = ? AND kind = 'in'")
    .pluck()
    .get(conversationId) as string | null;
  if (last === null) return null;
  const until = new Date(new Date(last).getTime() + WHATSAPP_WINDOW);
  return until > ctx.now() ? until.toISOString() : null;
}

const replySchema = z
  .object({
    body: z.string().trim().min(1, 'write something first').max(MAX_TEXT),
    done: z.boolean().optional(),
    /** A picture to send with it. */
    picture: z
      .object({ name: z.string().max(1000), data: fileData })
      .strict()
      .optional(),
  })
  .strict();

export interface PictureSending {
  workspace: Workspace;
  fetch?: typeof fetch;
}

/** Answers a text or WhatsApp message, from the business's number. */
export async function replyToText(
  ctx: Ctx,
  transport: SmsTransport,
  id: string,
  input: z.input<typeof replySchema>,
  pictures?: PictureSending,
): Promise<MailConversation> {
  const v = parseInput(replySchema, input, 'answer');
  const c = conversationRow(ctx, id);
  if (c.channel === 'email') throw new SamError('CONFLICT', 'They wrote by email. Answer there.');
  if (c.channel !== 'sms' && c.channel !== 'whatsapp') {
    throw new SamError('CONFLICT', 'They wrote on a social network. Answer there.');
  }
  if (c.ticket_id !== null) {
    throw new SamError('CONFLICT', 'This is a ticket now. Answer it there.');
  }
  const contactId = c.contact_id ?? '';
  const { phone } = getContact(ctx, contactId);
  if (phone === null) throw new SamError('VALIDATION', 'The customer has no phone number');
  if (
    suppressionReason(ctx, 'sms', phone) !== null ||
    suppressionReason(ctx, 'whatsapp', phone) !== null
  ) {
    throw new SamError('CONFLICT', 'They asked to get no more texts, so this was not sent.');
  }
  if (c.channel === 'whatsapp' && whatsappOpenUntil(ctx, id) === null) {
    throw new SamError(
      'CONFLICT',
      'WhatsApp only allows free answers within 24 hours of their last message. Send an approved template instead (Marketing > Texts).',
    );
  }
  const picture =
    v.picture === undefined
      ? null
      : await publishPicture(ctx, pictures, contactId, v.picture, c.channel);
  const m = await sendSms(ctx, transport, {
    contactId,
    text: v.body,
    kind: 'transactional',
    via: c.channel,
    ...(picture === null ? {} : { mediaUrl: picture.url }),
  });
  if (m.status !== 'sent') {
    if (picture !== null) picture.forget();
    throw new SamError('CONFLICT', `This can't be sent: ${m.statusReason ?? 'it was refused'}`);
  }
  ctx.db.transaction(() => {
    noteSentText(ctx, m);
    if (picture !== null) {
      ctx.db
        .prepare(
          `INSERT INTO text_files (id, message_id, name, size_bytes, stored_as, status, created_at)
           SELECT ?, id, ?, ?, ?, 'ready', ? FROM mail_messages WHERE message_id = ?`,
        )
        .run(
          ctx.newId(),
          picture.name,
          picture.size,
          picture.storedAs,
          timestamp(ctx),
          `msg:${m.id}`,
        );
    }
    ctx.db
      .prepare(
        `UPDATE mail_conversations SET unread = 0, status = ?, assignee_id = coalesce(assignee_id, ?)
         WHERE id = ?`,
      )
      .run(
        v.done === true ? 'done' : 'open',
        ctx.actor?.kind === 'user' ? (ctx.actor.id ?? null) : null,
        id,
      );
    if (v.done === true) giveTextToAi(ctx, id);
    else handOverText(ctx, id, 'team');
  })();
  return mailFromRow(conversationRow(ctx, id));
}

/** What phones and WhatsApp show inside a message. */
const SENDABLE = new Set(['jpg', 'png', 'gif']);

/**
 * The provider fetches a picture from a public address. SAM puts it on the business's own
 * relay, encrypted, behind a link nobody can guess that ends after a day, and checks that the
 * link really gives the picture before anything is sent.
 */
async function publishPicture(
  ctx: Ctx,
  how: PictureSending | undefined,
  contactId: string,
  picture: { name: string; data: string },
  via: Via,
) {
  if (how === undefined) throw new SamError('CONFLICT', 'Pictures are sent from the SAM app');
  const bytes = Buffer.from(picture.data, 'base64');
  const kind = fileKind(bytes);
  if (kind === null || !SENDABLE.has(kind) || (via === 'whatsapp' && kind === 'gif')) {
    throw new SamError(
      'VALIDATION',
      `Only ${via === 'whatsapp' ? 'JPG and PNG' : 'JPG, PNG and GIF'} pictures can be sent`,
    );
  }
  const name = checkedFile(picture.name, bytes);
  const file = attachFile(ctx, how.workspace, {
    recordType: 'contact',
    recordId: contactId,
    name,
    data: picture.data,
  });
  const link = createFileLink(ctx, file.id, { days: 1 });
  if (link.url === null) {
    throw new SamError(
      'CONFLICT',
      'To send a picture, connect your website relay first: your text provider fetches the picture from there.',
    );
  }
  const url = link.url.replace(/\/d\/([^/]+)$/, '/m/$1');
  const doFetch = how.fetch ?? fetch;
  await publishFileLinks(ctx, how.workspace, doFetch);
  const res = await doFetch(url, { method: 'GET' });
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) {
    throw new SamError(
      'CONFLICT',
      'Your website relay cannot hand out pictures yet: it needs an update. The text was not sent.',
    );
  }
  const storedAs = storeFile(how.workspace, bytes);
  return {
    url,
    name,
    size: bytes.length,
    storedAs,
    forget: () => {
      removeStoredFile(how.workspace, { stored_as: storedAs });
    },
  };
}

export interface HeldText {
  id: string;
  phone: string;
  via: Via;
  body: string;
  pictures: number;
  receivedAt: string;
}

/** Texts from numbers no contact has, newest first. */
export function heldTexts(ctx: Ctx): HeldText[] {
  return ctx.db
    .prepare(
      `SELECT id, phone, via, body, json_array_length(media) AS pictures, received_at AS receivedAt
       FROM text_held ORDER BY received_at DESC, id DESC LIMIT 200`,
    )
    .all() as HeldText[];
}

function heldRow(ctx: Ctx, id: string) {
  const row = ctx.db.prepare('SELECT * FROM text_held WHERE id = ?').get(id) as
    | {
        message_id: string;
        phone: string;
        via: Via;
        body: string;
        media: string;
        received_at: string;
      }
    | undefined;
  if (row === undefined) throw notFound('Text', id);
  return row;
}

const keepSchema = z
  .object({
    /** An existing contact whose number this is; without it a new contact is made. */
    contactId: z.string().min(1).optional(),
    firstName: z.string().trim().max(100).optional(),
    lastName: z.string().trim().max(100).optional(),
  })
  .strict();

/** Says whose number it is. Everything that number sent goes in the inbox. */
export function keepHeldText(
  ctx: Ctx,
  id: string,
  input: z.input<typeof keepSchema> = {},
): { contactId: string } {
  const v = parseInput(keepSchema, input, 'contact');
  const { phone } = heldRow(ctx, id);
  return ctx.db.transaction(() => {
    let contactId = v.contactId;
    if (contactId === undefined) {
      contactId = createContact(ctx, {
        phone,
        source: 'text',
        ...(v.firstName === undefined || v.firstName === '' ? {} : { firstName: v.firstName }),
        ...(v.lastName === undefined || v.lastName === '' ? {} : { lastName: v.lastName }),
      }).id;
    } else {
      const known = getContact(ctx, contactId).phone;
      if (known !== null && known !== phone) {
        throw new SamError(
          'CONFLICT',
          'This contact already has another phone number. Change it on their page first, or add a new contact.',
        );
      }
      if (known === null) updateContact(ctx, contactId, { phone });
    }
    // What came before must not count as old.
    takeTextsIn(ctx);
    for (const t of ctx.db
      .prepare('SELECT id FROM text_held WHERE phone = ? ORDER BY received_at, id')
      .pluck()
      .all(phone) as string[]) {
      const h = heldRow(ctx, t);
      ctx.db.prepare('DELETE FROM text_held WHERE id = ?').run(t);
      receiveSms(ctx, {
        from: h.phone,
        text: h.body,
        via: h.via,
        key: h.message_id,
        at: new Date(h.received_at),
        media: JSON.parse(h.media) as string[],
      });
    }
    takeTextsIn(ctx);
    return { contactId };
  })();
}

/** Throws a text from an unknown number away. */
export function dropHeldText(ctx: Ctx, id: string): void {
  heldRow(ctx, id);
  ctx.db.prepare('DELETE FROM text_held WHERE id = ?').run(id);
}

/** What the inbox shows with a text conversation, next to its messages. */
export function textDetails(ctx: Ctx, conversationId: string) {
  return {
    files: textFiles(ctx, conversationId),
    whatsappOpenUntil: whatsappOpenUntil(ctx, conversationId),
  };
}

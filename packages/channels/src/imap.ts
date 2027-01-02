import { isIP } from 'node:net';
import { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { z } from 'zod';
import {
  getSettings,
  isAutoReply,
  isLogMail,
  isMissedNotice,
  listMailboxes,
  logMail,
  mailId,
  maySaveMail,
  parseInput,
  receiveEmail,
  saveMail,
  takeMissedNotice,
  wantsNoEmail,
  type Ctx,
  type MailToSave,
  type ReplyAction,
  type Workspace,
} from '@sam/core';
import { isReallyFrom } from './mailCheck.js';

/**
 * Reads the business's own mailbox (IMAP, always over TLS) to spot replies, "unsubscribe"
 * replies and bounces to the emails SAM sent. The mailbox is opened read-only: SAM never
 * marks, moves or deletes anything there.
 */
export const IMAP_PRESETS = {
  gmail: { label: 'Gmail / Google Workspace', host: 'imap.gmail.com', port: 993 },
  outlook: { label: 'Outlook.com / Hotmail', host: 'outlook.office365.com', port: 993 },
  microsoft365: { label: 'Microsoft 365 (work email)', host: 'outlook.office365.com', port: 993 },
  icloud: { label: 'iCloud Mail', host: 'imap.mail.me.com', port: 993 },
  yahoo: { label: 'Yahoo Mail', host: 'imap.mail.yahoo.com', port: 993 },
  zoho: { label: 'Zoho Mail', host: 'imap.zoho.com', port: 993 },
} as const;
export type ImapPreset = keyof typeof IMAP_PRESETS;

export const imapConfigSchema = z
  .object({
    preset: z.enum(Object.keys(IMAP_PRESETS) as [ImapPreset, ...ImapPreset[]]).optional(),
    host: z.string().trim().min(1).max(253).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    /** "tls" is encrypted from the start (port 993); "starttls" upgrades (port 143). */
    security: z.enum(['tls', 'starttls']).optional(),
    user: z.string().trim().min(1).max(320),
    auth: z.union([
      z.object({ type: z.literal('password'), password: z.string().min(1).max(1000) }).strict(),
      z.object({ type: z.literal('oauth2'), accessToken: z.string().min(1).max(10_000) }).strict(),
    ]),
    mailbox: z.string().min(1).max(200).optional(),
    /** Only for servers with their own certificate authority (self-hosted mail). */
    ca: z.string().min(1).max(20_000).optional(),
  })
  .strict()
  .refine((c) => c.preset !== undefined || c.host !== undefined, {
    error: 'pick your email provider or enter the server address',
    path: ['host'],
  });
export type ImapConfig = z.input<typeof imapConfigSchema>;

export interface MailboxCheck {
  checked: number;
  counts: Record<ReplyAction | 'skipped', number>;
  /** Emails put on contacts' timelines, when saving is on. */
  saved?: number;
  /** Saving is on, but there is no folder with sent email to read. */
  noSentFolder?: boolean;
}

/** Saving email with contacts (see core's teamInbox). */
export interface SaveOptions {
  mailboxId: string;
  /** Who looks after new conversations. */
  ownerId?: string | null;
  /** Read back to this moment. */
  from: string;
  /** Email since this moment is new; older email is only kept. */
  since: string;
}

/** The parts of ImapFlow SAM uses, so tests can check failure handling. */
export type ImapClientFactory = (options: ConstructorParameters<typeof ImapFlow>[0]) => ImapFlow;

interface MailError {
  code?: unknown;
  authenticationFailed?: unknown;
  tlsFailed?: unknown;
  message?: unknown;
}

/** Turns IMAP errors into plain words a non-technical person can act on. */
export function explainImapError(error: unknown, signedIn = false): string {
  const e = (typeof error === 'object' && error !== null ? error : {}) as MailError;
  const code = typeof e.code === 'string' ? e.code : '';
  if (e.authenticationFailed === true || code === 'AUTHENTICATIONFAILED') {
    if (signedIn) {
      return 'The mailbox refused the sign-in. Check that IMAP is switched on for it, or sign in again in Settings > Google and Microsoft.';
    }
    return 'The mailbox refused the sign-in. Gmail, iCloud and Yahoo need an app password, not your normal password.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    return 'The mail server address was not found. Check the server name.';
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ECONNRESET')
    return 'Could not reach the mail server. Check the server name and port, and the internet connection.';
  if (code.startsWith('CERT_') || code.includes('CERT') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT')
    return "The mail server's security certificate is not trusted.";
  if (e.tlsFailed === true)
    return 'The mail server would not switch to a secure connection, so SAM did not sign in.';
  return `The mailbox could not be read: ${typeof e.message === 'string' ? e.message : String(error)}`;
}

const MAX_SOURCE = 256 * 1024;

function cursorKey(user: string, mailbox: string): string {
  return `imap_cursor:${user.toLowerCase()}:${mailbox}`;
}

function readCursor(ctx: Ctx, key: string): { uidValidity: string; lastUid: number } | null {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row === undefined
    ? null
    : (JSON.parse(row.value) as { uidValidity: string; lastUid: number });
}

function writeCursor(ctx: Ctx, key: string, uidValidity: string, lastUid: number): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, JSON.stringify({ uidValidity, lastUid }));
}

const firstAddress = (a: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(a) ? a[0] : a)?.value[0]?.address ?? '';

const addressesIn = (text: string) => text.match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+/g) ?? [];

/** Every address the email was delivered to, also when we got a hidden copy. */
function deliveredTo(parsed: ParsedMail): string[] {
  return parsed.headerLines.flatMap(({ key, line }) => {
    if (key === 'received') return /\bfor\s+<([^<>\s]+)>/i.exec(line)?.[1] ?? [];
    return ['to', 'cc', 'bcc', 'delivered-to', 'x-original-to', 'envelope-to'].includes(key)
      ? addressesIn(line.slice(line.indexOf(':') + 1))
      : [];
  });
}

function headersOf(parsed: ParsedMail): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of parsed.headers) {
    if (typeof v === 'string') headers[k.toLowerCase()] = v;
  }
  // The parser gathers the List-... headers of newsletters under one name.
  if (parsed.headers.has('list')) headers.list = 'yes';
  return headers;
}

const everyAddress = (a: AddressObject | AddressObject[] | undefined) =>
  [a ?? []]
    .flat()
    .flatMap((o) => o.value)
    .flatMap((v) => [v, ...(v.group ?? [])])
    .flatMap((v) => (v.address === undefined || v.address === '' ? [] : [v.address]));

/** An email as core saves it. */
const toSave = (ctx: Ctx, parsed: ParsedMail): MailToSave => ({
  messageId: parsed.messageId ?? null,
  refs: [...ids(parsed.references), ...ids(parsed.inReplyTo)],
  from: firstAddress(parsed.from),
  to: everyAddress(parsed.to),
  cc: everyAddress(parsed.cc),
  bcc: everyAddress(parsed.bcc),
  subject: parsed.subject ?? '',
  text: parsed.text ?? '',
  at: parsed.date ?? ctx.now(),
  attachments: parsed.attachments.flatMap((a) => a.filename ?? []),
});

/** Downloads and reads one email; null when it was deleted while we were reading. */
async function read(
  client: ImapFlow,
  uid: number,
  maxLength = MAX_SOURCE,
): Promise<ParsedMail | null> {
  const msg = await client.fetchOne(String(uid), { source: { maxLength } }, { uid: true });
  const source = msg === false ? undefined : msg.source;
  return source === undefined ? null : simpleParser(source, { skipHtmlToText: false });
}

/** A voicemail comes with its email, so that one is read as a whole. */
const MAX_VOICEMAIL = 12 * 1024 * 1024;

/** An email of the phone company about a missed call, as core takes it. */
async function missedNotice(
  ctx: Ctx,
  client: ImapFlow,
  uid: number,
  mail: ParsedMail,
  about: { from: string; host: string; workspace: Workspace | undefined },
): Promise<void> {
  const whole = (await read(client, uid, MAX_VOICEMAIL)) ?? mail;
  const sound = whole.attachments.find(
    (a) =>
      a.contentType.startsWith('audio/') || /\.(wav|mp3|m4a|aac|amr|ogg)$/i.test(a.filename ?? ''),
  );
  const { from } = about;
  const subject = mail.subject ?? '';
  const text = whole.text ?? '';
  const at = mail.date ?? ctx.now();
  takeMissedNotice(ctx, about.workspace, {
    id: mailId({ messageId: mail.messageId ?? null, from, subject, at, text }),
    from,
    subject,
    text,
    at,
    checked: isReallyFrom(mail.headerLines, from, about.host),
    sound:
      sound === undefined
        ? null
        : { name: sound.filename ?? 'voicemail.wav', bytes: sound.content },
  });
}

async function sentFolder(client: ImapFlow): Promise<string | null> {
  const folders = await client.list();
  return (
    (
      folders.find((f) => f.specialUse === '\\Sent') ??
      folders.find((f) => /^sent( (items|messages|mail))?$/i.test(f.name))
    )?.path ?? null
  );
}

/** How much of a folder one check looks through, so SAM stays quick; the next one goes on. */
const LOOK = 300;
const DOWNLOADS = 50;

/**
 * Saves the email with contacts in one folder, going on where the last check stopped. Only
 * the addresses are read first: email with anybody else is never downloaded.
 */
async function saveFolder(
  ctx: Ctx,
  client: ImapFlow,
  folder: { path: string; user: string; sent: boolean; upTo: number },
  save: SaveOptions,
): Promise<number> {
  const box = await client.mailboxOpen(folder.path, { readOnly: true });
  const key = `imap_save:${folder.user.toLowerCase()}:${folder.path}`;
  // Another start date, or a folder the server made anew, is read from the start again.
  const validity = `${box.uidValidity.toString()} ${save.from}`;
  const cursor = readCursor(ctx, key);
  const last = cursor?.uidValidity === validity ? cursor.lastUid : 0;
  const uids = asList(
    await client.search(
      last === 0 ? { since: new Date(save.from) } : { uid: `${String(last + 1)}:*` },
      { uid: true },
    ),
  )
    .filter((u) => u > last && u <= folder.upTo)
    .sort((a, b) => a - b)
    .slice(0, LOOK);
  if (uids.length === 0) return 0;
  const messages = await client.fetchAll(
    uids.join(','),
    { envelope: true, internalDate: true },
    { uid: true },
  );
  let downloads = 0;
  let saved = 0;
  for (const m of messages.sort((a, b) => a.uid - b.uid)) {
    const people = (list: { address?: string | undefined }[] | undefined) =>
      (list ?? []).flatMap((a) => a.address ?? []);
    const e = m.envelope;
    const about = {
      messageId: e?.messageId ?? null,
      from: people(e?.from)[0] ?? '',
      to: people(e?.to),
      cc: people(e?.cc),
      bcc: people(e?.bcc),
    };
    const came = new Date(m.internalDate ?? ctx.now());
    const log =
      folder.sent &&
      isLogMail(ctx, {
        from: about.from,
        subject: e?.subject ?? '',
        delivered: [...about.to, ...about.cc, ...about.bcc],
      });
    if (came.toISOString() >= save.from && (log || maySaveMail(ctx, folder.sent, about))) {
      if (downloads === DOWNLOADS) return saved;
      downloads++;
      const parsed = await read(client, m.uid);
      if (parsed !== null) {
        const mail = toSave(ctx, parsed);
        const quiet = isAutoReply({ headers: headersOf(parsed), subject: mail.subject });
        // Nobody else can put email in our Sent folder.
        const done = log
          ? logMail(ctx, mail, { checked: true, mailboxId: save.mailboxId }) === 'saved'
          : saveMail(ctx, mail, {
              sent: folder.sent,
              mailboxId: save.mailboxId,
              ownerId: save.ownerId ?? null,
              fresh: came.toISOString() >= save.since && !quiet && !wantsNoEmail(mail),
            }) !== null;
        if (done) saved++;
      }
    }
    writeCursor(ctx, key, validity, m.uid);
  }
  return saved;
}

const asList = (r: number[] | false | undefined): number[] => (Array.isArray(r) ? r : []);

const ids = (v: string | string[] | undefined) =>
  (Array.isArray(v) ? v : (v ?? '').split(/\s+/)).filter((x) => x !== '');

/**
 * Checks the mailbox for new email since the last check (the first time, the last
 * `lookBackDays` days) and handles each one. Safe to run as often as you like.
 */
export async function checkMailbox(
  ctx: Ctx,
  input: ImapConfig,
  options: {
    lookBackDays?: number;
    maxMessages?: number;
    client?: ImapClientFactory;
    /** For a support mailbox: new emails become tickets. */
    newMailTickets?: boolean;
    /** Whether someone new who writes becomes a contact (see core's ReceiveEmailOptions). */
    newMailContacts?: boolean;
    /** Which mailbox it is, when there are several. */
    mailboxId?: string;
    /** Save email with contacts too, received and sent. */
    save?: SaveOptions | null;
    /** Where a voicemail that comes with an email is kept until it is written down. */
    workspace?: Workspace;
  } = {},
): Promise<MailboxCheck> {
  const config = parseInput(imapConfigSchema, input, 'mailbox settings');
  const preset = config.preset === undefined ? undefined : IMAP_PRESETS[config.preset];
  const host = config.host ?? preset?.host ?? '';
  const security = config.security ?? (config.port === 143 ? 'starttls' : 'tls');
  const port = config.port ?? preset?.port ?? (security === 'tls' ? 993 : 143);
  const mailbox = config.mailbox ?? 'INBOX';
  const make = options.client ?? ((o) => new ImapFlow(o));
  const client = make({
    host,
    port,
    secure: security === 'tls',
    doSTARTTLS: security === 'starttls' ? true : undefined,
    auth:
      config.auth.type === 'password'
        ? { user: config.user, pass: config.auth.password }
        : { user: config.user, accessToken: config.auth.accessToken },
    tls: {
      minVersion: 'TLSv1.2',
      ...(isIP(host) === 0 ? { servername: host } : {}),
      ...(config.ca === undefined ? {} : { ca: config.ca }),
    },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 20_000,
  });
  const result: MailboxCheck = {
    checked: 0,
    counts: {
      replied: 0,
      auto_reply: 0,
      unsubscribed: 0,
      bounced: 0,
      unknown_sender: 0,
      duplicate: 0,
      skipped: 0,
    },
  };
  const own = new Set(
    [getSettings(ctx)?.fromEmail, ...listMailboxes(ctx).map((m) => m.email)].map((a) =>
      a?.toLowerCase(),
    ),
  );
  /** Sent in to be logged from this very mailbox: our Sent folder has the real one. */
  const inSent: string[] = [];
  try {
    await client.connect();
    const box = await client.mailboxOpen(mailbox, { readOnly: true });
    const key = cursorKey(config.user, mailbox);
    const validity = box.uidValidity.toString();
    const cursor = readCursor(ctx, key);
    let uids: number[];
    if (cursor?.uidValidity !== validity) {
      const since = new Date(ctx.now().getTime() - (options.lookBackDays ?? 7) * 86_400_000);
      uids = asList(await client.search({ since }, { uid: true }));
    } else {
      const found = asList(
        await client.search({ uid: `${String(cursor.lastUid + 1)}:*` }, { uid: true }),
      );
      uids = found.filter((u) => u > cursor.lastUid);
    }
    uids = uids.sort((a, b) => a - b).slice(0, options.maxMessages ?? 200);
    if (uids.length === 0 && cursor === null) writeCursor(ctx, key, validity, box.uidNext - 1);
    for (const uid of uids) {
      const parsed = await read(client, uid);
      if (parsed !== null) {
        const from = firstAddress(parsed.from);
        const subject = parsed.subject ?? '';
        if (isLogMail(ctx, { from, subject, delivered: deliveredTo(parsed) })) {
          const checked = isReallyFrom(parsed.headerLines, from, host);
          const { mailboxId } = options;
          logMail(ctx, toSave(ctx, parsed), {
            checked,
            ...(mailboxId === undefined ? {} : { mailboxId }),
          });
          if (!checked && own.has(from.toLowerCase()) && parsed.messageId !== undefined) {
            inSent.push(parsed.messageId);
          }
          result.counts.skipped++;
        } else if (isMissedNotice(ctx, from)) {
          await missedNotice(ctx, client, uid, parsed, {
            from,
            host,
            workspace: options.workspace,
          });
          result.counts.skipped++;
        } else if (own.has(from.toLowerCase())) {
          result.counts.skipped++;
        } else {
          const { action } = receiveEmail(
            ctx,
            {
              messageId: parsed.messageId ?? null,
              from,
              subject,
              replyTo: [...ids(parsed.inReplyTo), ...ids(parsed.references)],
              text: parsed.text ?? '',
              headers: headersOf(parsed),
              name: parsed.from?.value[0]?.name ?? null,
              answerTo: parsed.replyTo?.value[0]?.address ?? null,
              to: [...everyAddress(parsed.to), ...everyAddress(parsed.cc)],
              ...(parsed.date === undefined ? {} : { at: parsed.date }),
            },
            {
              newMailTickets: options.newMailTickets === true,
              ...(options.newMailContacts === undefined
                ? {}
                : { newMailContacts: options.newMailContacts }),
            },
          );
          result.counts[action]++;
        }
      } else {
        result.counts.skipped++;
      }
      result.checked++;
      writeCursor(ctx, key, validity, uid);
    }
    const { save } = options;
    if (save != null || inSent.length > 0) {
      const sent = await sentFolder(client);
      if (save != null) {
        result.noSentFolder = sent === null;
        // Never ahead of the replies above: those also stop automations and sign people out.
        const upTo = readCursor(ctx, key)?.lastUid ?? 0;
        const inbox = { path: mailbox, user: config.user, sent: false, upTo };
        result.saved = await saveFolder(ctx, client, inbox, save);
        if (sent !== null) {
          const ours = { path: sent, user: config.user, sent: true, upTo: Infinity };
          result.saved += await saveFolder(ctx, client, ours, save);
        }
      }
      if (sent !== null && inSent.length > 0) {
        await client.mailboxOpen(sent, { readOnly: true });
        for (const messageId of inSent) {
          const [uid] = asList(
            await client.search({ header: { 'message-id': messageId } }, { uid: true }),
          );
          const parsed = uid === undefined ? null : await read(client, uid);
          if (parsed !== null) logMail(ctx, toSave(ctx, parsed), { checked: true });
        }
      }
    }
  } catch (error) {
    throw new Error(explainImapError(error, config.auth.type === 'oauth2'), { cause: error });
  } finally {
    await client.logout().catch(() => undefined);
  }
  return result;
}

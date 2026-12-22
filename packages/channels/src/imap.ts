import { isIP } from 'node:net';
import { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { z } from 'zod';
import { getSettings, parseInput, receiveEmail, type Ctx, type ReplyAction } from '@sam/core';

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
export function explainImapError(error: unknown): string {
  const e = (typeof error === 'object' && error !== null ? error : {}) as MailError;
  const code = typeof e.code === 'string' ? e.code : '';
  if (e.authenticationFailed === true || code === 'AUTHENTICATIONFAILED') {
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
  const own = getSettings(ctx)?.fromEmail.toLowerCase();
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
      const msg = await client.fetchOne(
        String(uid),
        { source: { maxLength: MAX_SOURCE } },
        { uid: true },
      );
      // A message deleted while we were reading it has nothing to fetch.
      const source = msg === false ? undefined : msg.source;
      if (source !== undefined) {
        const parsed = await simpleParser(source, { skipHtmlToText: false });
        const from = firstAddress(parsed.from);
        if (from.toLowerCase() === own) {
          result.counts.skipped++;
        } else {
          const headers: Record<string, string> = {};
          for (const [k, v] of parsed.headers) {
            if (typeof v === 'string') headers[k.toLowerCase()] = v;
          }
          // The parser gathers the List-... headers of newsletters under one name.
          if (parsed.headers.has('list')) headers.list = 'yes';
          const { action } = receiveEmail(
            ctx,
            {
              messageId: parsed.messageId ?? null,
              from,
              subject: parsed.subject ?? '',
              replyTo: [...ids(parsed.inReplyTo), ...ids(parsed.references)],
              text: parsed.text ?? '',
              headers,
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
  } catch (error) {
    throw new Error(explainImapError(error), { cause: error });
  } finally {
    await client.logout().catch(() => undefined);
  }
  return result;
}

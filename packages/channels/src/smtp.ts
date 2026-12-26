import { isIP } from 'node:net';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { parseInput, type EmailTransport, type OutgoingEmail } from '@sam/core';

/**
 * Sends email through the client's own mailbox (Gmail, Outlook, iCloud, their web host...)
 * over SMTP. Mail then comes from their real address, lands in their Sent folder, and uses
 * their provider's reputation and limits. Connections always use TLS.
 */
export const SMTP_PRESETS = {
  gmail: { label: 'Gmail / Google Workspace', host: 'smtp.gmail.com', port: 465 },
  outlook: { label: 'Outlook.com / Hotmail', host: 'smtp-mail.outlook.com', port: 587 },
  microsoft365: { label: 'Microsoft 365 (work email)', host: 'smtp.office365.com', port: 587 },
  icloud: { label: 'iCloud Mail', host: 'smtp.mail.me.com', port: 587 },
  yahoo: { label: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', port: 465 },
  zoho: { label: 'Zoho Mail', host: 'smtp.zoho.com', port: 465 },
} as const;
export type SmtpPreset = keyof typeof SMTP_PRESETS;

export const smtpConfigSchema = z
  .object({
    preset: z.enum(Object.keys(SMTP_PRESETS) as [SmtpPreset, ...SmtpPreset[]]).optional(),
    host: z.string().trim().min(1).max(253).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    /** "tls" is encrypted from the start (usually port 465); "starttls" upgrades (587). */
    security: z.enum(['tls', 'starttls']).optional(),
    user: z.string().trim().min(1).max(320),
    /**
     * A password or app password, or an OAuth access token (needed for Microsoft 365 work
     * accounts, where password sign-in is being switched off).
     */
    auth: z.union([
      z.object({ type: z.literal('password'), password: z.string().min(1).max(1000) }).strict(),
      z.object({ type: z.literal('oauth2'), accessToken: z.string().min(1).max(10_000) }).strict(),
    ]),
    /** Only for servers with their own certificate authority (self-hosted mail). */
    ca: z.string().min(1).max(20_000).optional(),
  })
  .strict()
  .refine((c) => c.preset !== undefined || c.host !== undefined, {
    error: 'pick your email provider or enter the server address',
    path: ['host'],
  });
export type SmtpConfig = z.input<typeof smtpConfigSchema>;

export interface SmtpTransport extends EmailTransport {
  /** Signs in to the server without sending anything, to check the details work. */
  verify: () => Promise<void>;
  close: () => void;
}

interface MailError {
  code?: unknown;
  responseCode?: unknown;
  message?: unknown;
}

/** Turns SMTP errors into plain words a non-technical person can act on. */
export function explainSmtpError(error: unknown, signedIn = false): string {
  const e = (typeof error === 'object' && error !== null ? error : {}) as MailError;
  const detail = typeof e.message === 'string' ? e.message : String(error);
  switch (e.code) {
    case 'EAUTH':
      if (signedIn) {
        return `Your email provider refused the sign-in. With Microsoft 365, “Authenticated SMTP” must be allowed for this mailbox: ask whoever runs your Microsoft 365. Otherwise sign in again in Settings > Google and Microsoft (${detail})`;
      }
      return `Your email provider refused the sign-in. Check the address and password; Gmail, iCloud and Yahoo need an "app password" (${detail})`;
    case 'ECONNECTION':
    case 'ESOCKET':
    case 'ETIMEDOUT':
    case 'EDNS':
      return `Couldn't reach your email server. Check the internet connection and server address (${detail})`;
    case 'ETLS':
      return `Couldn't make a secure connection to your email server (${detail})`;
    case 'EENVELOPE':
      return `Your email server refused an email address (the sender or the recipient) (${detail})`;
    case 'EMESSAGE':
      return typeof e.responseCode === 'number' && e.responseCode >= 500
        ? `Your email server refused the message (${detail})`
        : `Your email server asked to try again later (${detail})`;
    default:
      return detail;
  }
}

export function createSmtpTransport(input: SmtpConfig): SmtpTransport {
  const config = parseInput(smtpConfigSchema, input, 'email connection');
  const preset = config.preset === undefined ? undefined : SMTP_PRESETS[config.preset];
  const host = config.host ?? preset?.host ?? '';
  const port = config.port ?? preset?.port ?? 587;
  const implicitTls = (config.security ?? (port === 465 ? 'tls' : 'starttls')) === 'tls';
  const mailer = nodemailer.createTransport({
    pool: true,
    maxConnections: 1,
    host,
    port,
    // Either encrypted from the start, or upgraded with STARTTLS; never plain text.
    secure: implicitTls,
    requireTLS: !implicitTls,
    tls: {
      minVersion: 'TLSv1.2',
      ...(isIP(host) === 0 ? { servername: host } : {}),
      ...(config.ca === undefined ? {} : { ca: config.ca }),
    },
    auth:
      config.auth.type === 'password'
        ? { user: config.user, pass: config.auth.password }
        : { type: 'OAuth2', user: config.user, accessToken: config.auth.accessToken },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });
  return {
    send: async (email: OutgoingEmail) => {
      const domain = email.from.address.slice(email.from.address.lastIndexOf('@') + 1);
      try {
        const info = await mailer.sendMail({
          from: { name: email.from.name, address: email.from.address },
          ...(email.replyTo === undefined ? {} : { replyTo: email.replyTo }),
          to: email.to,
          ...(email.cc === undefined ? {} : { cc: email.cc }),
          // Who gets it is said to the mail server only, so hidden copies are never in the email.
          ...(email.deliverTo === undefined
            ? {}
            : { envelope: { from: email.from.address, to: email.deliverTo } }),
          subject: email.subject,
          text: email.text,
          html: email.html,
          headers: email.headers,
          messageId: `<${email.messageId}@${domain}>`,
          ...(email.calendar === undefined
            ? {}
            : { icalEvent: { method: email.calendar.method, content: email.calendar.content } }),
          attachments: [...(email.inline ?? []), ...(email.attachments ?? [])],
        });
        return { providerMessageId: info.messageId };
      } catch (error) {
        throw new Error(explainSmtpError(error, config.auth.type === 'oauth2'), { cause: error });
      }
    },
    verify: async () => {
      try {
        await mailer.verify();
      } catch (error) {
        throw new Error(explainSmtpError(error, config.auth.type === 'oauth2'), { cause: error });
      }
    },
    close: () => {
      mailer.close();
    },
  };
}

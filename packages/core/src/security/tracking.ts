import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { hmacSha256, safeEqual, workspaceSecret } from './secrets.js';

/**
 * Tracking links in emails carry a signed token, so nobody can forge opens or clicks for
 * another contact, and the click redirect can't be abused to send people to other sites.
 */
export type TrackingPayload =
  | { kind: 'open'; contactId: string; messageId: string }
  | { kind: 'click'; contactId: string; messageId: string; url: string }
  /** Topics are only in a person's own preferences link, for the relay's page to show. */
  | {
      kind: 'unsubscribe';
      contactId: string;
      messageId: string;
      topics?: { key: string; name: string; on: boolean }[] | undefined;
    }
  | {
      kind: 'survey';
      contactId: string;
      messageId: string;
      survey: 'csat' | 'nps';
      ticketId?: string | undefined;
    }
  /** A booking's cancel and move link; messageId is the booking's id, page its page's address. */
  | {
      kind: 'booking';
      contactId: string;
      messageId: string;
      page?: string | undefined;
      host?: string | undefined;
    }
  /** A quote's accept link; messageId is the quote's id, label what the page shows. */
  | { kind: 'quote'; contactId: string; messageId: string; label?: string | undefined }
  /** A double opt-in confirm link; messageId is the request's id. Stops working after expiresAt. */
  | { kind: 'confirm'; contactId: string; messageId: string; expiresAt: string }
  /** Stops automatic card payments; messageId is the agreement's id (revenue/cardAgreements.ts). */
  | { kind: 'card'; contactId: string; messageId: string }
  /** Someone's own link to a survey (service/ownSurveys.ts); messageId is made for each link. */
  | { kind: 'ask'; contactId: string; messageId: string; survey: string };

const payloadSchema = z.union([
  z
    .object({ kind: z.literal('open'), contactId: z.string().min(1), messageId: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal('click'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      url: z.url({ protocol: /^https?$/ }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('unsubscribe'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      topics: z
        .array(z.object({ key: z.string(), name: z.string(), on: z.boolean() }).strict())
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('survey'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      survey: z.enum(['csat', 'nps']),
      ticketId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('booking'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      page: z.string().min(1).max(60).optional(),
      host: z.string().min(1).max(60).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('quote'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      label: z.string().max(200).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal('card'), contactId: z.string().min(1), messageId: z.string().min(1) })
    .strict(),
  z
    .object({
      kind: z.literal('ask'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      survey: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal('confirm'),
      contactId: z.string().min(1),
      messageId: z.string().min(1),
      expiresAt: z.iso.datetime(),
    })
    .strict(),
]);

const SECRET_KEY = 'tracking_secret';

export function signTrackingToken(ctx: Ctx, payload: TrackingPayload): string {
  const body = Buffer.from(JSON.stringify(payloadSchema.parse(payload))).toString('base64url');
  return `${body}.${hmacSha256(workspaceSecret(ctx, SECRET_KEY), body)}`;
}

/** Returns the payload, or null if the token was altered, forged or malformed. */
export function verifyTrackingToken(ctx: Ctx, token: string): TrackingPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.length > 4096) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!safeEqual(signature, hmacSha256(workspaceSecret(ctx, SECRET_KEY), body))) return null;
  try {
    const parsed = payloadSchema.safeParse(
      JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

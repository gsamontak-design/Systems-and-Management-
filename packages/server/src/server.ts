import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  authenticateApiKey,
  createContact,
  escapeHtml,
  findContactByEmail,
  getContact,
  getSettings,
  identify,
  isSamError,
  recordEvent,
  unsubscribe,
  verifyInboundWebhook,
  verifyTrackingToken,
  type Ctx,
} from '@sam/core';
import {
  bearerToken,
  HttpError,
  parseJsonObject,
  readBody,
  sendError,
  sendJson,
  sendRaw,
} from './http.js';

export interface SamServerOptions {
  ctx: Ctx;
  /** Largest accepted request body. Default 64 KB. */
  maxBodyBytes?: number;
}

// A 1x1 transparent GIF for open tracking.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const eventBody = z
  .object({
    type: z.string(),
    email: z.string().optional(),
    contactId: z.string().optional(),
    anonymousId: z.string().optional(),
    occurredAt: z.string().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    idempotencyKey: z.string().optional(),
  })
  .strict();

const identifyBody = z
  .object({
    anonymousId: z.string().min(1).max(200),
    email: z.string(),
    traits: z
      .object({
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        phone: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(
      400,
      `Invalid request: ${result.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return result.data;
}

/** Finds the contact for an email, creating one if it's new (like any CRM's "identify"). */
function contactForEmail(
  ctx: Ctx,
  email: string,
  traits: {
    firstName?: string | undefined;
    lastName?: string | undefined;
    phone?: string | undefined;
  } = {},
): string {
  const existing = findContactByEmail(ctx, email);
  if (existing !== null) return existing.id;
  return createContact(ctx, { email, source: 'api', ...traits }).id;
}

function minuteBucket(ctx: Ctx): string {
  return ctx.now().toISOString().slice(0, 16);
}

/** Records tracking events, ignoring ones for contacts that have since been deleted. */
function recordTracking(ctx: Ctx, input: Parameters<typeof recordEvent>[1]): void {
  try {
    recordEvent(ctx, input);
  } catch (error) {
    if (!isSamError(error, 'NOT_FOUND')) throw error;
  }
}

/** A small, self-contained page (no scripts, no outside files). */
function sendPage(res: ServerResponse, status: number, title: string, inner: string): void {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#222}` +
    `button{font:inherit;padding:.6em 1.4em;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style>` +
    `</head><body>${inner}</body></html>`;
  sendRaw(
    res,
    status,
    {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
    html,
  );
}

function businessName(ctx: Ctx): string {
  return getSettings(ctx)?.businessName ?? 'this sender';
}

function unsubscribeToken(ctx: Ctx, token: string) {
  const payload = verifyTrackingToken(ctx, token);
  return payload?.kind === 'unsubscribe' ? payload : null;
}

const BAD_LINK =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. To stop emails, reply to any email with “unsubscribe”.</p>';

type Handler = (
  ctx: Ctx,
  req: IncomingMessage,
  res: ServerResponse,
  param: string,
  body: Buffer,
) => void;

const routes: { method: string; pattern: RegExp; handler: Handler }[] = [
  {
    method: 'GET',
    pattern: /^\/health$/,
    handler: (_ctx, _req, res) => {
      sendJson(res, 200, { ok: true });
    },
  },
  {
    method: 'POST',
    pattern: /^\/v1\/events$/,
    handler: (ctx, req, res, _param, body) => {
      authenticateApiKey(ctx, bearerToken(req));
      const v = parse(eventBody, parseJsonObject(body));
      const event = ctx.db.transaction(() => {
        const contactId =
          v.contactId ?? (v.email === undefined ? undefined : contactForEmail(ctx, v.email));
        return recordEvent(ctx, {
          type: v.type,
          source: 'api',
          ...(contactId === undefined ? {} : { contactId }),
          ...(v.anonymousId === undefined ? {} : { anonymousId: v.anonymousId }),
          ...(v.occurredAt === undefined ? {} : { occurredAt: v.occurredAt }),
          ...(v.properties === undefined ? {} : { properties: v.properties }),
          ...(v.idempotencyKey === undefined ? {} : { idempotencyKey: `api:${v.idempotencyKey}` }),
        });
      })();
      sendJson(res, 201, { event });
    },
  },
  {
    method: 'POST',
    pattern: /^\/v1\/identify$/,
    handler: (ctx, req, res, _param, body) => {
      authenticateApiKey(ctx, bearerToken(req));
      const v = parse(identifyBody, parseJsonObject(body));
      const result = ctx.db.transaction(() => {
        const contactId = contactForEmail(ctx, v.email, v.traits ?? {});
        const linked = identify(ctx, v.anonymousId, contactId);
        return { contact: getContact(ctx, contactId), linkedEvents: linked };
      })();
      sendJson(res, 200, result);
    },
  },
  {
    method: 'GET',
    pattern: /^\/t\/o\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      const payload = verifyTrackingToken(ctx, token);
      if (payload?.kind === 'open') {
        recordTracking(ctx, {
          type: 'email.opened',
          contactId: payload.contactId,
          source: 'tracking',
          properties: { messageId: payload.messageId },
          idempotencyKey: `open:${payload.messageId}:${payload.contactId}:${minuteBucket(ctx)}`,
        });
      }
      // Always answer with the pixel so a bad token reveals nothing.
      sendRaw(res, 200, { 'Content-Type': 'image/gif', 'Content-Length': PIXEL.length }, PIXEL);
    },
  },
  {
    method: 'GET',
    pattern: /^\/t\/c\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      const payload = verifyTrackingToken(ctx, token);
      if (payload?.kind !== 'click') throw new HttpError(400, 'This link is not valid');
      recordTracking(ctx, {
        type: 'email.clicked',
        contactId: payload.contactId,
        source: 'tracking',
        properties: { messageId: payload.messageId, url: payload.url },
        idempotencyKey: `click:${payload.messageId}:${payload.contactId}:${payload.url}:${minuteBucket(ctx)}`,
      });
      sendRaw(res, 302, { Location: payload.url });
    },
  },
  {
    // Shows a button rather than unsubscribing straight away, because email security
    // scanners open every link in an email.
    method: 'GET',
    pattern: /^\/u\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      if (unsubscribeToken(ctx, token) === null) {
        sendPage(res, 400, 'Link not valid', BAD_LINK);
        return;
      }
      const name = escapeHtml(businessName(ctx));
      sendPage(
        res,
        200,
        'Unsubscribe',
        `<h1>Unsubscribe?</h1><p>You will stop getting marketing emails from ${name}.</p>` +
          `<form method="post"><button type="submit">Unsubscribe</button></form>`,
      );
    },
  },
  {
    // The button above, and one-click unsubscribe from the inbox (RFC 8058).
    method: 'POST',
    pattern: /^\/u\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      const payload = unsubscribeToken(ctx, token);
      if (payload === null) {
        sendPage(res, 400, 'Link not valid', BAD_LINK);
        return;
      }
      try {
        unsubscribe(
          ctx,
          payload.contactId,
          'email',
          `unsubscribe link (message ${payload.messageId})`,
        );
      } catch (error) {
        // A deleted contact gets no more email anyway.
        if (!isSamError(error, 'NOT_FOUND')) throw error;
      }
      sendPage(
        res,
        200,
        'Unsubscribed',
        `<h1>You’re unsubscribed</h1><p>You won’t get marketing emails from ${escapeHtml(businessName(ctx))} any more.</p>`,
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/hooks\/([A-Za-z0-9]+)$/,
    handler: (ctx, req, res, hookId, body) => {
      const signature = req.headers['x-sam-signature'];
      const hook = verifyInboundWebhook(
        ctx,
        hookId,
        body,
        typeof signature === 'string' ? signature : undefined,
      );
      const payload = parseJsonObject(body);
      const { email, contactId, ...properties } = payload;
      if (typeof email !== 'string' && typeof contactId !== 'string') {
        throw new HttpError(400, 'The payload needs an "email" or "contactId"');
      }
      const delivery = req.headers['x-sam-delivery'];
      const event = ctx.db.transaction(() =>
        recordEvent(ctx, {
          type: hook.eventType,
          contactId:
            typeof contactId === 'string' ? contactId : contactForEmail(ctx, email as string),
          source: 'api',
          properties: { ...properties, webhookId: hook.id },
          ...(typeof delivery === 'string' && delivery !== ''
            ? { idempotencyKey: `hook:${hook.id}:${delivery}` }
            : {}),
        }),
      )();
      sendJson(res, 202, { eventId: event.id });
    },
  },
];

/**
 * SAM's local HTTP server: the events API for websites and apps, email open/click tracking,
 * unsubscribe pages and inbound webhooks. No framework, no outside services.
 */
export function createSamServer(options: SamServerOptions): Server {
  const maxBody = options.maxBodyBytes ?? 64 * 1024;
  return createServer((req, res) => {
    void (async () => {
      try {
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        const matches = routes.filter((r) => r.pattern.test(path));
        if (matches.length === 0) throw new HttpError(404, 'Not found');
        const route = matches.find((r) => r.method === req.method);
        if (route === undefined) {
          res.setHeader('Allow', matches.map((r) => r.method).join(', '));
          throw new HttpError(405, 'Method not allowed');
        }
        const param = route.pattern.exec(path)?.[1] ?? '';
        const body = req.method === 'POST' ? await readBody(req, maxBody) : Buffer.alloc(0);
        route.handler(options.ctx, req, res, param, body);
      } catch (error) {
        sendError(res, error);
      }
    })();
  });
}

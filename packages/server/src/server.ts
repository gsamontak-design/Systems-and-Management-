import { readFileSync, statSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  assertMaySendEvents,
  doorOf,
  authenticateApiKey,
  cancelBookingByToken,
  bookingToChange,
  moveBookingByToken,
  timesToMoveTo,
  formatBookingTime,
  confirmOptIn,
  answerQuote,
  quoteForToken,
  recordQuoteOpened,
  quotePageOf,
  choicesHtml,
  pickedIds,
  pickedCents,
  type Quote,
  contactForEmail,
  escapeHtml,
  finishOwnFlow,
  OWN_SIGN_IN_PATH,
  getContact,
  getSettings,
  identify,
  receiveWebhook,
  webhookReply,
  type ActionRegistry,
  recordEvent,
  isSamError,
  recordSurveyAnswer,
  recordTrackingHit,
  contactTopics,
  saveTopicChoices,
  surveyFormHtml,
  surveyLink,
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
import { handleApi, signedInAt, type AppOptions, type CameBy } from './api.js';
import { savePersonFromAddon } from './addon.js';
import { handlePublicApi } from './publicApi/handle.js';

export interface SamServerOptions {
  ctx: Ctx;
  /** Largest accepted request body. Default 64 KB. */
  maxBodyBytes?: number;
  /** The app's signed-in API at /api/<operation>, used by SAM's screens. */
  app?: AppOptions;
  /** The built screens (packages/web/dist). When set, GET / serves the app. */
  webDir?: string;
}

const WEB_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

/**
 * The screens may only talk to this server, and no other site may frame them. Pictures may
 * come from any https site, so email designs show their images while you build them.
 */
const APP_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; " +
  "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * SAM only listens on this computer, but a web page can still reach it through DNS
 * rebinding: its own name is switched to point at 127.0.0.1, so the browser treats SAM as
 * that page's site (Host and Origin both say the attacker's name). The screens and their
 * API therefore only answer when the browser asked for SAM by a local name.
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLocalHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false;
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader);
  return m !== null && LOCAL_HOSTS.has((m[1] ?? '').toLowerCase());
}

/** Serves a file of the built app, or null when there is no such file. */
function sendWebFile(res: ServerResponse, webDir: string, path: string): boolean {
  const root = resolve(webDir);
  const wanted = path === '/' ? '/index.html' : path;
  if (!/^\/[A-Za-z0-9_./-]+$/.test(wanted) || wanted.includes('..')) return false;
  const file = resolve(join(root, wanted));
  if (!file.startsWith(root + sep)) return false;
  const type = WEB_TYPES[extname(file)];
  if (type === undefined) return false;
  try {
    if (!statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  const body = readFileSync(file);
  sendRaw(
    res,
    200,
    {
      'Content-Type': type,
      'Content-Length': body.length,
      'Content-Security-Policy': APP_CSP,
      'X-Frame-Options': 'DENY',
      // Built files have hashed names, so they can be cached; the page itself cannot.
      'Cache-Control': wanted.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-store',
    },
    body,
  );
  return true;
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

/** A small, self-contained page (no scripts, no outside files). */
function sendPage(
  res: ServerResponse,
  status: number,
  title: string,
  inner: string,
  images = '',
): void {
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
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${images}form-action 'self'; frame-ancestors 'none'`,
    },
    html,
  );
}

function businessName(ctx: Ctx): string {
  return getSettings(ctx)?.businessName ?? 'this sender';
}

/** The email topics for the person a link is for, or none if there are none or they are gone. */
function topicsFor(ctx: Ctx, contactId: string | undefined) {
  if (contactId === undefined) return [];
  try {
    return contactTopics(ctx, contactId);
  } catch {
    return [];
  }
}

function unsubscribeToken(ctx: Ctx, token: string) {
  const payload = verifyTrackingToken(ctx, token);
  return payload?.kind === 'unsubscribe' ? payload : null;
}

/** Twin of the relay's BAD_CONFIRM (packages/relay/src/site.ts). */
const BAD_CONFIRM =
  '<h1>This link doesn’t work</h1><p>It may be more than a week old or copied wrongly. Fill in the form again to get a new one.</p>';
/** A booking's own page: pick another free time, or cancel. Twin of the relay's (relay/src/site.ts). */
function changeBookingHtml(ctx: Ctx, token: string, notice = ''): string {
  const booking = bookingToChange(ctx, token);
  const days = new Map<string, string[]>();
  for (const t of booking === null ? [] : timesToMoveTo(ctx, booking)) {
    const label = `<label style="display:inline-block;margin:3px;padding:.3em .6em;border:1px solid #ccc;border-radius:6px"><input type="radio" name="start" value="${escapeHtml(t.start)}" required> ${escapeHtml(t.time)}</label>`;
    days.set(t.day, [...(days.get(t.day) ?? []), label]);
  }
  const times = [...days]
    .map(([day, list]) => `<h3>${escapeHtml(day)}</h3><p>${list.join('')}</p>`)
    .join('');
  return (
    `<h1>Change your booking with ${escapeHtml(businessName(ctx))}</h1>` +
    (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
    (times === ''
      ? ''
      : `<p><a href="#cancel">Cancel it instead</a></p><form method="post"><h2>Move it to another time</h2>${times}<button type="submit" name="do" value="move">Move my booking</button></form><hr>`) +
    `<h2 id="cancel">Cancel your booking?</h2><form method="post"><button type="submit">Yes, cancel it</button></form>`
  );
}

const BAD_BOOKING =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to your confirmation email instead.</p>';
const BAD_QUOTE =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to the quote email instead.</p>';

/** The pictures of the products, and the one that tells it was opened. */
const QUOTE_IMAGES = "img-src 'self' data:; ";

function quoteForm(
  ctx: Ctx,
  quote: Quote,
  notice: string,
  o: { picks?: string[]; name?: string; note?: string; seen?: string; preview?: boolean } = {},
): string {
  const q = quotePageOf(ctx, quote);
  return (
    `<h1>Your quote</h1><p><strong>${escapeHtml(q.label)}</strong></p>` +
    (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
    `<form method="post">${choicesHtml(q, o.picks ?? pickedIds(q, null))}` +
    (o.preview === true
      ? `<p><strong>This is a preview.</strong> Your customer types their name here, and accepts or declines.</p></form>`
      : `<p><label>Your name<br><input type="text" name="name" value="${escapeHtml(o.name ?? '')}" maxlength="200" required></label></p>` +
        `<p><label>Anything to add? (optional)<br><textarea name="note" maxlength="2000" rows="3">${escapeHtml(o.note ?? '')}</textarea></label></p>` +
        `<p><button type="submit" name="decision" value="accept">Accept quote</button> ` +
        `<button type="submit" name="decision" value="decline">Decline</button></p></form>`) +
    (o.seen === undefined ? '' : `<img src="${escapeHtml(o.seen)}" alt="" width="1" height="1">`)
  );
}

const BAD_SURVEY =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to the email instead.</p>';
const BAD_LINK =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. To stop emails, reply to any email with “unsubscribe”.</p>';

type Handler = (
  ctx: Ctx,
  req: IncomingMessage,
  res: ServerResponse,
  param: string,
  body: Buffer,
  /** The steps automations can run; left out, webhooks always get the usual reply. */
  registry: ActionRegistry | undefined,
) => void | Promise<void>;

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
      assertMaySendEvents(authenticateApiKey(ctx, bearerToken(req)));
      const v = parse(eventBody, parseJsonObject(body));
      const event = ctx.db.transaction(() => {
        const contactId =
          v.contactId ?? (v.email === undefined ? undefined : contactForEmail(ctx, v.email).id);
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
      assertMaySendEvents(authenticateApiKey(ctx, bearerToken(req)));
      const v = parse(identifyBody, parseJsonObject(body));
      const result = ctx.db.transaction(() => {
        const contactId = contactForEmail(ctx, v.email, v.traits ?? {}).id;
        const linked = identify(ctx, v.anonymousId, contactId);
        return { contact: getContact(ctx, contactId), linkedEvents: linked };
      })();
      sendJson(res, 200, result);
    },
  },
  {
    method: 'GET',
    pattern: /^\/t\/o\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, req, res, token) => {
      if (verifyTrackingToken(ctx, token)?.kind === 'open')
        recordTrackingHit(ctx, token, undefined, req.headers['user-agent']);
      // Always answer with the pixel so a bad token reveals nothing.
      sendRaw(res, 200, { 'Content-Type': 'image/gif', 'Content-Length': PIXEL.length }, PIXEL);
    },
  },
  {
    method: 'GET',
    pattern: /^\/t\/c\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, req, res, token) => {
      const payload = verifyTrackingToken(ctx, token);
      if (payload?.kind !== 'click') throw new HttpError(400, 'This link is not valid');
      recordTrackingHit(ctx, token, undefined, req.headers['user-agent']);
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
      const topics = topicsFor(ctx, unsubscribeToken(ctx, token)?.contactId);
      if (topics.length > 0) {
        // An email preferences page: keep the kinds of email they still want.
        sendPage(
          res,
          200,
          'Email preferences',
          `<h1>Your email preferences</h1><p>Choose which emails you get from ${name}.</p>` +
            `<form method="post"><input type="hidden" name="choice" value="topics">` +
            topics
              .map(
                (t) =>
                  `<p><label><input type="checkbox" name="topic" value="${escapeHtml(t.key)}"${t.wanted ? ' checked' : ''}> <strong>${escapeHtml(t.name)}</strong>${t.description === null ? '' : `<br><small>${escapeHtml(t.description)}</small>`}</label></p>`,
              )
              .join('') +
            `<p><button type="submit">Save my choices</button></p></form>` +
            `<form method="post"><p>Or stop all marketing emails from ${name}: <button type="submit">Unsubscribe from all</button></p></form>`,
        );
        return;
      }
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
    handler: (ctx, _req, res, token, body) => {
      const payload = unsubscribeToken(ctx, token);
      if (payload === null) {
        sendPage(res, 400, 'Link not valid', BAD_LINK);
        return;
      }
      const form = new URLSearchParams(body.toString('utf8'));
      if (form.get('choice') === 'topics' && topicsFor(ctx, payload.contactId).length > 0) {
        saveTopicChoices(ctx, payload.contactId, form.getAll('topic'), 'preferences page');
        sendPage(
          res,
          200,
          'Preferences saved',
          `<h1>Thanks, your choices are saved</h1><p>You can change them again from the link in any email.</p>`,
        );
        return;
      }
      recordTrackingHit(ctx, token);
      sendPage(
        res,
        200,
        'Unsubscribed',
        `<h1>You’re unsubscribed</h1><p>You won’t get marketing emails from ${escapeHtml(businessName(ctx))} any more.</p>`,
      );
    },
  },
  {
    // A number clicked in a survey email: saved only when Send is pressed.
    method: 'GET',
    pattern: /^\/r\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, req, res, token) => {
      const link = surveyLink(ctx, token);
      if (link === null) {
        sendPage(res, 400, 'Link not valid', BAD_SURVEY);
        return;
      }
      const s = Number.parseInt(
        new URL(req.url ?? '/', 'http://localhost').searchParams.get('s') ?? '',
        10,
      );
      sendPage(
        res,
        200,
        'Your answer',
        surveyFormHtml(link.survey, Number.isInteger(s) ? s : null, businessName(ctx)),
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/r\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token, body) => {
      const link = surveyLink(ctx, token);
      if (link === null) {
        sendPage(res, 400, 'Link not valid', BAD_SURVEY);
        return;
      }
      const form = new URLSearchParams(body.toString('utf8'));
      try {
        recordSurveyAnswer(ctx, token, {
          // A missing score must not count as 0 (a valid NPS answer).
          score: /^\d{1,2}$/.test(form.get('s') ?? '') ? Number(form.get('s')) : Number.NaN,
          comment: form.get('comment'),
        });
      } catch (error) {
        if (!isSamError(error, 'VALIDATION')) throw error;
        sendPage(res, 200, 'Your answer', surveyFormHtml(link.survey, null, businessName(ctx)));
        return;
      }
      sendPage(
        res,
        200,
        'Thank you',
        `<h1>Thank you!</h1><p>Your answer helps ${escapeHtml(businessName(ctx))} do better.</p>`,
      );
    },
  },
  {
    // A booking's cancel link: nothing happens until the button is pressed.
    method: 'GET',
    pattern: /^\/b\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      if (verifyTrackingToken(ctx, token)?.kind !== 'booking') {
        sendPage(res, 400, 'Link not valid', BAD_BOOKING);
        return;
      }
      sendPage(res, 200, 'Change your booking', changeBookingHtml(ctx, token));
    },
  },
  {
    method: 'POST',
    pattern: /^\/b\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token, body) => {
      const form = new URLSearchParams(body.toString('utf8'));
      if (form.get('do') === 'move') {
        try {
          const b = moveBookingByToken(ctx, token, form.get('start') ?? '');
          if (b === null) {
            sendPage(res, 400, 'Link not valid', BAD_BOOKING);
            return;
          }
          const when = formatBookingTime(b.startsAt, getSettings(ctx)?.timezone ?? 'UTC');
          sendPage(
            res,
            200,
            'Your booking is moved',
            `<h1>Your booking is moved</h1><p><strong>${escapeHtml(when)}</strong></p>` +
              `<p>You’ll get an updated calendar invitation by email. ${escapeHtml(businessName(ctx))}</p>`,
          );
        } catch (error) {
          if (!isSamError(error, 'CONFLICT')) throw error;
          sendPage(res, 409, 'Change your booking', changeBookingHtml(ctx, token, error.message));
        }
        return;
      }
      if (cancelBookingByToken(ctx, token) === null) {
        sendPage(res, 400, 'Link not valid', BAD_BOOKING);
        return;
      }
      sendPage(
        res,
        200,
        'Cancelled',
        `<h1>Your booking is cancelled</h1><p>You’ll get an email to confirm it. ${escapeHtml(businessName(ctx))}</p>`,
      );
    },
  },
  {
    // A double opt-in link: nothing happens until the button is pressed.
    method: 'GET',
    pattern: /^\/c\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      const p = verifyTrackingToken(ctx, token);
      if (p?.kind !== 'confirm' || ctx.now().toISOString() > p.expiresAt) {
        sendPage(res, 400, 'Link not valid', BAD_CONFIRM);
        return;
      }
      sendPage(
        res,
        200,
        'Confirm your email',
        `<h1>Get emails from ${escapeHtml(businessName(ctx))}?</h1>` +
          `<form method="post"><button type="submit">Yes, send me emails</button></form>`,
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/c\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token) => {
      if (!confirmOptIn(ctx, token)) {
        sendPage(res, 400, 'Link not valid', BAD_CONFIRM);
        return;
      }
      sendPage(
        res,
        200,
        'Confirmed',
        `<h1>Thanks, you’re confirmed</h1><p>You’ll get emails from ${escapeHtml(businessName(ctx))}.</p>`,
      );
    },
  },
  {
    // A quote's accept link: nothing happens until a button is pressed.
    method: 'GET',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, req, res, token) => {
      const quote = quoteForToken(ctx, token);
      if (quote === null) {
        sendPage(res, 400, 'Link not valid', BAD_QUOTE);
        return;
      }
      const preview = new URL(req.url ?? '/', 'http://localhost').searchParams.has('preview');
      sendPage(
        res,
        200,
        'Your quote',
        quoteForm(ctx, quote, '', preview ? { preview } : { seen: `${token}/seen` }),
        QUOTE_IMAGES,
      );
    },
  },
  {
    // The page's own picture: only a person's browser asks for it, not an email scanner. The
    // seller looking at it on this computer doesn't count.
    method: 'GET',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)\/seen$/,
    handler: (ctx, req, res, token) => {
      if (!isLocalHost(req.headers.host) && quoteForToken(ctx, token) !== null) {
        recordQuoteOpened(ctx, token);
      }
      sendRaw(res, 200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' }, PIXEL);
    },
  },
  {
    method: 'POST',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)$/,
    handler: (ctx, _req, res, token, body) => {
      const quote = quoteForToken(ctx, token);
      if (quote === null) {
        sendPage(res, 400, 'Link not valid', BAD_QUOTE);
        return;
      }
      const form = new URLSearchParams(body.toString('utf8'));
      const name = form.get('name')?.trim() ?? '';
      const note = form.get('note')?.trim().slice(0, 2000) ?? '';
      const choice = form.get('decision');
      const q = quotePageOf(ctx, quote);
      const fields = Object.fromEntries(
        [...form.keys()].map((k) => [k, form.getAll(k).join('\n')]),
      );
      const picks = pickedIds(q, fields);
      if (choice === 'update') {
        sendPage(
          res,
          200,
          'Your quote',
          quoteForm(ctx, quote, '', { picks, name, note }),
          QUOTE_IMAGES,
        );
        return;
      }
      const decision = choice === 'accept' ? 'accepted' : choice === 'decline' ? 'declined' : null;
      if (name === '' || decision === null) {
        sendPage(
          res,
          400,
          'Your quote',
          quoteForm(ctx, quote, 'Please type your name, then choose.', { picks, name, note }),
          QUOTE_IMAGES,
        );
        return;
      }
      const totalCents = pickedCents(q, picks);
      if (
        decision === 'accepted' &&
        q.lines.some((l) => l.optional) &&
        form.get('shown') !== String(totalCents)
      ) {
        const notice = 'The total has changed with your choices. Check it, then accept again.';
        sendPage(
          res,
          200,
          'Your quote',
          quoteForm(ctx, quote, notice, { picks, name, note }),
          QUOTE_IMAGES,
        );
        return;
      }
      try {
        answerQuote(ctx, token, {
          decision,
          name,
          note,
          ...(decision !== 'accepted' ? {} : { picks, totalCents }),
        });
      } catch (error) {
        if (!isSamError(error, 'CONFLICT')) throw error;
        sendPage(res, 409, 'Your quote', `<h1>${escapeHtml(error.message)}</h1>`);
        return;
      }
      sendPage(
        res,
        200,
        'Thank you',
        decision === 'accepted'
          ? `<h1>Thank you, ${escapeHtml(name)}</h1><p>${escapeHtml(businessName(ctx))} has your acceptance and will be in touch.</p>`
          : `<h1>Thanks for letting us know</h1><p>${escapeHtml(businessName(ctx))} will see that you declined.</p>`,
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/hooks\/([A-Za-z0-9]+)$/,
    handler: async (ctx, req, res, hookId, body, registry) => {
      const signature = req.headers['x-sam-signature'];
      const delivery = req.headers['x-sam-delivery'];
      const event = receiveWebhook(ctx, {
        hookId,
        body,
        signature: typeof signature === 'string' ? signature : undefined,
        delivery: typeof delivery === 'string' ? delivery : undefined,
      });
      const reply = registry === undefined ? null : await webhookReply(ctx, registry, event);
      if (reply === null) {
        sendJson(res, 202, { eventId: event.id });
        return;
      }
      sendRaw(
        res,
        reply.status,
        {
          'Content-Type':
            reply.type === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        },
        reply.body,
      );
    },
  },
];

/** The largest request each operation takes. */
function bodyLimit(operation: string): number {
  // A recording or video up to 45 MB (MAX_SOUND_BYTES) arrives base64 encoded (a third larger).
  if (['addCallNote', 'attachFile'].includes(operation)) return 61 * 1024 * 1024;
  // A file up to 10 MB comes the same way.
  return [
    'addTemplateFile',
    'sendChatFile',
    'addKnowledgeDocument',
    'addEtsyFile',
    'addBankFile',
    'markAccountingSent',
    'moveIn',
    'readAdReport',
    'saveAdReport',
    'importDesign',
    'addUpdatePart',
  ].includes(operation)
    ? 14 * 1024 * 1024 + 4096
    : 1024 * 1024;
}

/**
 * SAM's local HTTP server: the events API for websites and apps, email open/click tracking,
 * unsubscribe pages and inbound webhooks. No framework, no outside services.
 */
export function createSamServer(options: SamServerOptions): Server {
  return createServer(samListener(options));
}

const oneHeader = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(',') : v);

/**
 * How a request got here and from which address, or null when no way in fits. While the owner
 * has not opened one, that is "here" for this computer's own names and null for the rest.
 */
function cameBy(
  options: SamServerOptions,
  req: IncomingMessage,
  overNetwork: boolean,
): CameBy | null {
  const { headers } = req;
  const via = oneHeader(headers['x-forwarded-for']);
  const door = doorOf(
    options.ctx,
    {
      overNetwork,
      host: headers.host,
      forwardedProto: oneHeader(headers['x-forwarded-proto']),
      forwarded: ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded'].some(
        (h) => headers[h] !== undefined,
      ),
    },
    isLocalHost(headers.host),
    options.app?.outside?.networkHosts() ?? [],
  );
  if (door === null) return null;
  // The last one is what the program in front of SAM saw itself; earlier ones can be made up.
  const address = door === 'elsewhere' ? via?.split(',').at(-1)?.trim() : undefined;
  return { door, address: address ?? req.socket.remoteAddress ?? '' };
}

/** Answers requests; `overNetwork` for the listener other computers reach (see outside.ts). */
export function samListener(options: SamServerOptions, overNetwork = false): RequestListener {
  const maxBody = options.maxBodyBytes ?? 64 * 1024;
  return (req, res) => {
    void (async () => {
      try {
        const from = cameBy(options, req, overNetwork);
        const here = from?.door === 'here';
        const asked = new URL(req.url ?? '/', 'http://localhost').pathname;
        // The practice copy: the same screens, on data of its own (see practice.ts).
        const practising = asked.startsWith('/practice/');
        const path = practising ? asked.slice('/practice'.length) : asked;
        const api = /^\/api\/([A-Za-z]{1,40})$/.exec(path);
        if (api !== null) {
          if (from === null || (practising && !here)) {
            throw new HttpError(403, 'Open SAM at http://127.0.0.1');
          }
          // From outside, nobody sends anything big before signing in.
          const limit =
            here || signedInAt(options.ctx, req, from.door) ? bodyLimit(api[1] ?? '') : 16 * 1024;
          const body = req.method === 'POST' ? await readBody(req, limit) : Buffer.alloc(0);
          const copy = practising ? (options.app?.practice?.open() ?? null) : null;
          if (practising && copy === null) {
            throw new HttpError(409, 'The practice copy was thrown away. Go back to the real SAM.');
          }
          const { ctx, app } = copy ?? options;
          await handleApi(ctx, req, res, api[1] ?? '', body, app ?? {}, from);
          return;
        }
        // The browser add-on, in a browser on this computer (see addon.ts).
        if (path === '/add-on/person' && !overNetwork && !practising) {
          if (!here) throw new HttpError(403, 'Open SAM at http://127.0.0.1');
          const body = await readBody(req, 16 * 1024);
          await savePersonFromAddon(options.ctx, req, res, body, options.app ?? {});
          return;
        }
        // Back from Google's or Microsoft's own page, in the browser on this computer.
        if (path === OWN_SIGN_IN_PATH && req.method === 'GET' && !overNetwork && !practising) {
          if (!here) throw new HttpError(403, 'Open SAM at http://127.0.0.1');
          const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
          const done = await finishOwnFlow(
            options.ctx,
            { state: q.get('state'), code: q.get('code'), error: q.get('error') },
            options.app?.fetch === undefined ? {} : { fetch: options.app.fetch },
          );
          sendPage(
            res,
            done.ok ? 200 : 400,
            'SAM',
            `<h1>${done.ok ? 'Done' : 'That did not work'}</h1><p>${escapeHtml(done.message)}</p><p>You can close this page and go back to SAM.</p>`,
          );
          return;
        }
        // The public API: for programs on this computer that hold a key (see publicApi/).
        if (
          !overNetwork &&
          !practising &&
          path.startsWith('/v1/') &&
          !routes.some((r) => r.pattern.test(path))
        ) {
          if (!here) {
            throw new HttpError(403, 'Open SAM at http://127.0.0.1');
          }
          const body =
            req.method === 'GET'
              ? Buffer.alloc(0)
              : await readBody(req, bodyLimit(path.slice('/v1/actions/'.length)));
          const url = new URL(req.url ?? '/', 'http://localhost');
          await handlePublicApi(options.ctx, req, res, url, body, options.app ?? {});
          return;
        }
        const matches = practising || overNetwork ? [] : routes.filter((r) => r.pattern.test(path));
        if (matches.length === 0) {
          const isRead = req.method === 'GET' || req.method === 'HEAD';
          if (
            isRead &&
            options.webDir !== undefined &&
            from !== null &&
            (here || !practising) &&
            sendWebFile(res, options.webDir, path)
          ) {
            return;
          }
          throw new HttpError(404, 'Not found');
        }
        const route = matches.find((r) => r.method === req.method);
        if (route === undefined) {
          res.setHeader('Allow', matches.map((r) => r.method).join(', '));
          throw new HttpError(405, 'Method not allowed');
        }
        const param = route.pattern.exec(path)?.[1] ?? '';
        const body = req.method === 'POST' ? await readBody(req, maxBody) : Buffer.alloc(0);
        await route.handler(options.ctx, req, res, param, body, options.app?.registry);
      } catch (error) {
        sendError(res, error);
      }
    })();
  };
}

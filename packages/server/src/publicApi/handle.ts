import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  apiKeyUser,
  audit,
  authenticateApiKey,
  builtInActions,
  endRepeatable,
  isSamError,
  SamError,
  startRepeatable,
  type ApiKey,
  type Ctx,
  type User,
} from '@sam/core';
import { attachmentHeader, OPERATIONS, redact, type AppOptions } from '../api.js';
import { bearerToken, HttpError, parseJsonObject, sendJson, sendRaw } from '../http.js';
import { roleAllows, runFor, SENDS } from '../limited.js';
import { Download, type Args, type Operation } from '../opkit.js';
import { PER_MINUTE } from './limit.js';
import { openApi } from './openapi.js';
import { byKey, ROUTES, type Route } from './routes.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/** Requests per key in the minute that is running. Starts again with SAM: it guards, it doesn't bill. */
const counts = new WeakMap<Ctx['db'], Map<string, { minute: number; n: number }>>();
function countRequest(ctx: Ctx, key: ApiKey, res: ServerResponse): void {
  const byId = counts.get(ctx.db) ?? new Map<string, { minute: number; n: number }>();
  counts.set(ctx.db, byId);
  const now = ctx.now().getTime();
  const minute = Math.floor(now / 60_000);
  const seen = byId.get(key.id);
  const n = seen?.minute === minute ? seen.n + 1 : 1;
  byId.set(key.id, { minute, n });
  if (n <= PER_MINUTE) return;
  res.setHeader('Retry-After', String(60 - Math.floor((now % 60_000) / 1000)));
  throw new SamError(
    'RATE_LIMITED',
    `More than ${String(PER_MINUTE)} requests in a minute. Wait a moment, then go on.`,
  );
}

const PATTERNS = ROUTES.map((route) => ({
  route,
  names: [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? ''),
  pattern: new RegExp(`^/v1${route.path.replace(/\{\w+\}/g, '([A-Za-z0-9_-]{1,100})')}$`),
}));

interface Found {
  name: string;
  route: Route | null;
  args: Args;
  /** Set when the screen's list comes whole, so it is cut into pages here. */
  page: { limit: number; after: string | null } | null;
}

/** Filters arrive as text; the operation's own description says what each should be. */
export function readQuery(schema: z.ZodType, given: URLSearchParams): Args {
  const { properties = {} } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  const out: Args = {};
  for (const [key, value] of given) {
    const about = properties[key];
    if (about === undefined) {
      throw new SamError(
        'VALIDATION',
        `Unknown filter: ${key}. It can take: ${Object.keys(properties).join(', ') || 'only limit and after'}`,
      );
    }
    const type = typeof about === 'object' ? about.type : undefined;
    if (type === 'array') out[key] = value.split(',');
    else if (type === 'boolean' && /^(true|false)$/.test(value)) out[key] = value === 'true';
    else if ((type === 'integer' || type === 'number') && /^-?\d+(\.\d+)?$/.test(value)) {
      out[key] = Number(value);
    } else out[key] = value;
  }
  return out;
}

function listArgs(route: Route, query: URLSearchParams): Pick<Found, 'args' | 'page'> {
  const schema = route.query ?? z.object({});
  const own = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }).properties ?? {};
  if ('after' in own) return { args: readQuery(schema, query), page: null };
  const limit = Number(query.get('limit') ?? DEFAULT_LIMIT);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new SamError(
      'VALIDATION',
      `"limit" must be a whole number from 1 to ${String(MAX_LIMIT)}`,
    );
  }
  const after = query.get('after');
  query.delete('limit');
  query.delete('after');
  return { args: readQuery(schema, query), page: { limit, after } };
}

function find(req: IncomingMessage, url: URL, body: Buffer): Found {
  const action = /^\/v1\/actions\/([A-Za-z]{1,40})$/.exec(url.pathname)?.[1];
  if (action !== undefined) {
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST for actions');
    const args = body.length === 0 ? {} : parseJsonObject(body);
    return { name: action, route: null, args, page: null };
  }
  const here = PATTERNS.filter((p) => p.pattern.test(url.pathname));
  if (here.length === 0) {
    throw new HttpError(
      404,
      'There is nothing at this address. GET /v1/openapi.json lists them all.',
    );
  }
  const match = here.find((p) => p.route.method === req.method);
  if (match === undefined) {
    throw new HttpError(405, `Use ${here.map((p) => p.route.method).join(' or ')} here`);
  }
  const { route, names, pattern } = match;
  const values = pattern.exec(url.pathname)?.slice(1) ?? [];
  const places = Object.fromEntries(names.map((n, i) => [n, values[i] ?? '']));
  if (route.method === 'GET') {
    if (route.query === undefined) {
      if (url.search !== '') throw new SamError('VALIDATION', 'This address takes no filters');
      return { name: route.op, route, args: route.args(places, {}), page: null };
    }
    const { args, page } = listArgs(route, url.searchParams);
    return { name: route.op, route, args: route.args(places, args), page };
  }
  const given = body.length === 0 ? {} : parseJsonObject(body);
  if (route.body === undefined && body.length > 0) {
    throw new SamError('VALIDATION', 'This address takes no body');
  }
  // Extra fields would otherwise pass unseen where the operation only looks for its own.
  if (route.body !== undefined) {
    const known = Object.keys(
      z.toJSONSchema(route.body, { io: 'input', unrepresentable: 'any' }).properties ?? {},
    );
    const extra = Object.keys(given).filter((k) => !known.includes(k));
    if (extra.length > 0) {
      throw new SamError(
        'VALIDATION',
        `Unknown field: ${extra.join(', ')}. It can take: ${known.join(', ') || 'nothing'}`,
      );
    }
  }
  return { name: route.op, route, args: route.args(places, given), page: null };
}

/** What sends to customers, or starts automations that can. */
const reachesCustomers = (name: string, op: Operation, route: Route | null): boolean =>
  route?.quiet !== true && op.reads !== true && (SENDS.has(name) || op.permission === 'automate');

function checkKey(key: ApiKey, user: User, found: Found): Operation {
  const op = Object.hasOwn(OPERATIONS, found.name) ? OPERATIONS[found.name] : undefined;
  if (op === undefined) throw new HttpError(404, `There is no action called ${found.name}`);
  if (!byKey(found.name, op)) {
    throw new SamError('FORBIDDEN', 'Only a person can do this, in SAM itself');
  }
  if (key.parts !== null && (found.route === null || !key.parts.includes(found.route.part))) {
    throw new SamError('FORBIDDEN', 'This key does not reach this part of SAM');
  }
  if (key.access !== 'change' && op.reads !== true) {
    throw new SamError('FORBIDDEN', 'This key can only read');
  }
  if (!key.maySend && reachesCustomers(found.name, op, found.route)) {
    throw new SamError('FORBIDDEN', 'This key may not send to customers or change automations');
  }
  if (!roleAllows(user, found.name, op)) {
    throw new SamError('FORBIDDEN', `${user.name} (${user.roleName}) is not allowed to do that`);
  }
  return op;
}

/** Every list looks the same: the records, and where the next page starts (null: no more). */
function shape(found: Found, result: unknown): unknown {
  const pick: (r: never) => unknown = found.route?.pick ?? ((r) => r);
  const picked = pick(result as never) ?? null;
  if (found.page !== null && Array.isArray(picked)) {
    const all = picked as { id?: string }[];
    const { limit, after } = found.page;
    const from = after === null ? 0 : all.findIndex((r) => r.id === after) + 1;
    if (after !== null && from === 0) {
      throw new SamError(
        'VALIDATION',
        '"after" is not on this list any more. Start again without it.',
      );
    }
    const data = all.slice(from, from + limit);
    return { data, next: from + limit < all.length ? (data.at(-1)?.id ?? null) : null };
  }
  if (found.route?.query === undefined) return { data: picked };
  const page = picked as { items: unknown; nextCursor: string | null };
  return { data: page.items, next: page.nextCursor };
}

const REPEAT_KEY = /^[\x21-\x7e]{1,200}$/;

/**
 * Answers /v1/...: SAM's public API. A key stands for a person, so what it reaches is what
 * their role, limits and hidden fields allow, and then what the key itself allows.
 */
export async function handlePublicApi(
  ctx: Ctx,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  body: Buffer,
  options: AppOptions,
): Promise<void> {
  if (url.pathname === '/v1/openapi.json' && req.method === 'GET') {
    sendJson(res, 200, openApi());
    return;
  }
  const key = authenticateApiKey(ctx, bearerToken(req));
  countRequest(ctx, key, res);
  const user = apiKeyUser(ctx, key);
  const found = find(req, url, body);
  const op = checkKey(key, user, found);
  const registry = options.registry ?? builtInActions();
  const acting: Ctx = {
    ...ctx,
    actor: { kind: 'api', id: user.id, name: `${user.name} (key “${key.name}”)` },
  };
  const run = () =>
    runFor(acting, user, found.name, op, found.args, registry, (c, a) =>
      op.run(c, a, { user, options, registry, whole: acting }),
    );

  if (op.reads === true) {
    answer(res, 200, await run(), found);
    return;
  }
  const given = req.headers['idempotency-key'];
  const repeat = typeof given === 'string' ? given : null;
  if (repeat !== null) {
    if (!REPEAT_KEY.test(repeat)) {
      throw new SamError(
        'VALIDATION',
        'Idempotency-Key must be 1 to 200 plain letters, digits or signs',
      );
    }
    const before = startRepeatable(
      ctx,
      key.id,
      repeat,
      `${req.method ?? ''} ${url.pathname}\n${body.toString('utf8')}`,
    );
    if (before !== null) {
      res.setHeader('Idempotent-Replayed', 'true');
      sendJson(res, before.status, JSON.parse(before.answer ?? '{"data":null}'));
      return;
    }
  }
  const status = found.route?.method === 'POST' && /^(create|add|log)/.test(found.name) ? 201 : 200;
  try {
    const result = await run();
    audit(acting, {
      action: `api.${found.name}`,
      summary: `${user.name}’s key “${key.name}” used ${found.name}`,
      details: { args: redact(found.args), keyId: key.id },
    });
    if (repeat !== null) {
      const kept = result instanceof Download ? null : JSON.stringify(shape(found, result));
      endRepeatable(ctx, key.id, repeat, { status, answer: kept });
    }
    answer(res, status, result, found);
  } catch (error) {
    if (repeat !== null) {
      // A plain refusal changed nothing, so it may be tried again. After anything unexpected
      // nobody knows how far it got: the repeat hears the same, and does nothing.
      const refused = isSamError(error) || error instanceof HttpError;
      const failed = { error: { code: 'INTERNAL', message: 'Something went wrong' } };
      endRepeatable(
        ctx,
        key.id,
        repeat,
        refused ? null : { status: 500, answer: JSON.stringify(failed) },
      );
    }
    throw error;
  }
}

function answer(res: ServerResponse, status: number, result: unknown, found: Found): void {
  if (result instanceof Download) {
    sendRaw(
      res,
      200,
      {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': attachmentHeader(result.name),
        'Content-Length': result.bytes.length,
      },
      result.bytes,
    );
    return;
  }
  sendJson(res, status, shape(found, result));
}

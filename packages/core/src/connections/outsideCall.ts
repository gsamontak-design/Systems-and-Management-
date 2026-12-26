import { SamError } from '../errors.js';
import { readBytes } from '../workflows/webRequest.js';

/** How the services of Google, Microsoft, Zoom and the social networks are reached (tests replace it). */
export interface OutsideDeps {
  fetch?: typeof fetch;
}

/** The only places these connections ever talk to. */
const HOSTS = new Set([
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'admin.googleapis.com',
  'login.microsoftonline.com',
  'graph.microsoft.com',
  'zoom.us',
  'api.zoom.us',
  'bsky.social',
  'graph.facebook.com',
  'api.telegram.org',
]);
const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 5 * 1024 * 1024;

export type Row = Record<string, unknown>;
/** Answers from outside are never trusted to have the right shape. */
export const row = (v: unknown): Row =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Row) : {};
export const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? v.map(row) : []);
export const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export interface OutsideAnswer {
  status: number;
  body: Row;
}

export interface OutsideRequest {
  method?: string;
  token?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  /** Bytes as they are, or a form with a file in it. */
  body?: Uint8Array<ArrayBuffer> | FormData;
}

async function send(
  name: string,
  address: string,
  init: OutsideRequest,
  deps: OutsideDeps,
): Promise<Response> {
  const url = new URL(address);
  if (url.protocol !== 'https:' || !HOSTS.has(url.host)) {
    throw new SamError('CONFLICT', `${name} sent SAM to an address it does not know`);
  }
  const body =
    init.form !== undefined
      ? new URLSearchParams(init.form).toString()
      : init.json !== undefined
        ? JSON.stringify(init.json)
        : init.body;
  try {
    return await (deps.fetch ?? fetch)(url, {
      method: init.method ?? (body === undefined ? 'GET' : 'POST'),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        ...(init.form === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
        ...(init.json === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(init.token === undefined ? {} : { Authorization: `Bearer ${init.token}` }),
        ...init.headers,
      },
      ...(body === undefined ? {} : { body }),
    });
  } catch (cause) {
    throw new SamError('CONFLICT', `${name} could not be reached. Is the internet on?`, { cause });
  }
}

/** One request to a service; the answer comes back whatever its status is. */
export async function askOutside(
  name: string,
  address: string,
  init: OutsideRequest = {},
  deps: OutsideDeps = {},
): Promise<OutsideAnswer> {
  const res = await send(name, address, init, deps);
  const bytes = await readBytes(res, MAX_ANSWER + 1);
  if (bytes.length > MAX_ANSWER) throw new SamError('CONFLICT', `${name} sent too much at once`);
  let body: unknown = null;
  try {
    body = JSON.parse(bytes.toString('utf8'));
  } catch {
    // An empty answer, or a page instead of data: the status says enough.
  }
  return { status: res.status, body: row(body) };
}

/** A file from a service, at most `max` bytes. It may live on another https address there. */
export async function fetchOutside(
  name: string,
  address: string,
  max: number,
  init: OutsideRequest,
  deps: OutsideDeps = {},
): Promise<{ status: number; bytes: Buffer; next: string | null }> {
  const res = await send(name, address, init, deps);
  return {
    status: res.status,
    bytes: await readBytes(res, max + 1),
    next: res.headers.get('location'),
  };
}

/** What a service said went wrong, short enough to show. */
export function outsideProblem(name: string, a: OutsideAnswer): SamError {
  const error = a.body.error;
  const says =
    text(row(error).message) ?? text(a.body.error_description) ?? text(a.body.message) ?? '';
  const line = (says.split(/[\r\n]/)[0] ?? '').slice(0, 200);
  return new SamError(
    'CONFLICT',
    a.status === 429
      ? `${name} asks SAM to slow down. It tries again by itself.`
      : `${name} answered ${String(a.status)}${line === '' ? '' : `: ${line}`}`,
  );
}

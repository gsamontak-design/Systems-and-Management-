import { z } from 'zod';
import { SamError } from '../errors.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';
import { fillFields } from '../channels/templates.js';
import { fillDeep, stepValues } from './values.js';
import { htmlToText, pageTitle } from './pageText.js';
import type { ActionRegistry } from './actions.js';
export { isPrivateAddress } from '../security/publicFetch.js';

/**
 * The "Send to a web address" workflow step (like n8n's HTTP Request node): calls another
 * app's API with details of the contact. To keep the client's own network safe it only
 * calls public https addresses, never their router, printer or other local machines.
 */
export type WebRequestDeps = PublicFetchDeps;

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'cookie',
  'connection',
  'transfer-encoding',
]);
const MAX_RESPONSE = 64 * 1024;

const TIMEOUT_MS = 15_000;
const MAX_PAGE_TEXT = 20_000;
/** How many times a page may send us on to another address (each one is checked again). */
const MAX_HOPS = 3;

/** The start of an answer, at most `max` bytes; the rest is never downloaded. */
export async function readBytes(res: Response, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early closes the connection.
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= max) break;
  }
  return Buffer.concat(chunks).subarray(0, max);
}

async function readText(res: Response): Promise<string> {
  return new TextDecoder().decode(await readBytes(res, MAX_RESPONSE));
}

/**
 * Opens a public web address, following at most a few redirects and checking each address on
 * the way, all within the time limit. Throws when the site answers with an error.
 */
export async function openPublic(
  start: URL,
  accept: string,
  deps: WebRequestDeps,
  timeoutMs = TIMEOUT_MS,
): Promise<{ res: Response; url: URL }> {
  let url = start;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    const res = await publicFetch(
      url,
      { signal, headers: { 'User-Agent': 'SAM-Workflow/1', Accept: accept } },
      deps,
    );
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (next !== null) {
      await res.body?.cancel();
      url = new URL(next, url);
      continue;
    }
    if (res.status >= 300) throw new Error(`${url.hostname} answered ${String(res.status)}`);
    return { res, url };
  }
  throw new Error('That page keeps sending us to another address');
}

const MAX_FEED = 5 * 1024 * 1024;

/** The text of a feed, in the character set it says it uses. */
export async function fetchFeed(
  address: string,
  deps: WebRequestDeps = {},
): Promise<{ text: string; url: string }> {
  const { res, url } = await openPublic(
    new URL(address),
    'application/rss+xml, application/atom+xml, application/xml, text/xml',
    deps,
  );
  const bytes = await readBytes(res, MAX_FEED + 1);
  if (bytes.length > MAX_FEED) throw new Error('That feed is larger than 5 MB');
  const charset =
    /charset="?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1] ??
    /^[^>]{0,200}encoding=["']([\w-]+)/.exec(bytes.toString('latin1', 0, 300))?.[1];
  let decoder = new TextDecoder();
  try {
    decoder = new TextDecoder(charset);
  } catch {
    // A made-up character set: read it as UTF-8.
  }
  return { text: decoder.decode(bytes), url: url.href };
}

/** Fills {{tags}} in a web address, each value made safe for one. */
function fillUrl(url: string, values: Record<string, string>): URL {
  const encoded = Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, encodeURIComponent(v)]),
  );
  return new URL(fillFields(url, encoded));
}

/** An address as people write it: "example.com" means https://example.com. */
function pageAddress(text: string): URL {
  try {
    return new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new SamError('VALIDATION', `"${text.slice(0, 100)}" is not a web address`);
  }
}

const params = z
  .object({
    url: z.url({ protocol: /^https$/, error: 'must be an https:// address' }).max(2000),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    headers: z
      .record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(2000))
      .refine((h) => Object.keys(h).length <= 20, 'at most 20 headers')
      .refine(
        (h) => Object.keys(h).every((k) => !FORBIDDEN_HEADERS.has(k.toLowerCase())),
        'those headers are set automatically',
      )
      .optional(),
    /** Sent as JSON. Text values can use personal fields, e.g. "{{email}}". */
    body: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export function registerWebRequestAction(
  registry: ActionRegistry,
  deps: WebRequestDeps = {},
): ActionRegistry {
  registry.register({
    name: 'read_web_page',
    label: 'Read a web page',
    description:
      'Open a public web page and give later steps its words: {{steps.<id>.title}} and {{steps.<id>.text}}, e.g. to let the AI summarise it.',
    params: z
      .object({
        url: z
          .string()
          .trim()
          .max(2000)
          .regex(/^(https?:\/\/|\{\{)/i, 'must start with https:// or be a {{tag}}'),
      })
      .strict(),
    run: async (ac, p) => {
      let url: URL;
      try {
        url = fillUrl(p.url, stepValues(ac));
      } catch {
        // The whole address may come from a tag, e.g. {{custom.website}}.
        url = pageAddress(fillFields(p.url, stepValues(ac)));
      }
      const { res, url: opened } = await openPublic(url, 'text/html, text/plain', deps);
      const type = res.headers.get('content-type') ?? 'text/html';
      if (!/^(text\/(html|plain)|application\/xhtml\+xml)/i.test(type)) {
        await res.body?.cancel();
        throw new SamError('VALIDATION', `${opened.hostname} sent a file, not a web page`);
      }
      const page = await readText(res);
      const plain = /^text\/plain/i.test(type);
      return {
        title: plain ? '' : pageTitle(page).slice(0, 300),
        text: (plain ? page.trim() : htmlToText(page)).slice(0, MAX_PAGE_TEXT),
        url: opened.href,
      };
    },
  });
  return registry.register({
    name: 'web_request',
    label: 'Send to a web address',
    description: 'Call another app (its API or webhook) with details of the contact.',
    params,
    run: async (ac, p) => {
      const { stepKey } = ac;
      const values = stepValues(ac);
      const url = fillUrl(p.url, values);
      if (url.protocol !== 'https:') throw new SamError('VALIDATION', 'Only https:// addresses');
      const method = p.method ?? (p.body === undefined ? 'GET' : 'POST');
      const request = {
        method,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'User-Agent': 'SAM-Workflow/1',
          'Idempotency-Key': stepKey,
          ...(p.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(p.headers ?? {}),
        },
        ...(p.body === undefined || method === 'GET'
          ? {}
          : { body: JSON.stringify(fillDeep(p.body, values)) }),
      };
      const res = await publicFetch(url, request, deps);
      const text = await readText(res);
      if (res.status >= 300) {
        // Thrown so the step is retried (1 and 10 minutes later) before it counts as failed.
        throw new Error(`${url.hostname} answered ${String(res.status)}: ${text.slice(0, 200)}`);
      }
      let response: unknown = text.slice(0, 1000);
      try {
        if (text.length <= 4000) response = JSON.parse(text);
      } catch {
        // Not JSON: keep the start of the text.
      }
      return { status: res.status, response };
    },
  });
}

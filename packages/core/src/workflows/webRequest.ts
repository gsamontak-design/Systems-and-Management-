import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { SamError } from '../errors.js';
import { getContact } from '../crm/contacts.js';
import { fieldValues, fillFields } from '../channels/templates.js';
import { getSettings } from '../settings/settings.js';
import type { ActionRegistry } from './actions.js';

/**
 * The "Send to a web address" workflow step (like n8n's HTTP Request node): calls another
 * app's API with details of the contact. To keep the client's own network safe it only
 * calls public https addresses, never their router, printer or other local machines.
 */
export interface WebRequestDeps {
  fetch?: typeof fetch;
  /** Looks up the IP addresses of a host name. */
  lookup?: (host: string) => Promise<string[]>;
}

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

/** True for loopback, private, link-local and other addresses that aren't the public internet. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped !== undefined) return isPrivateAddress(mapped);
  const family = isIP(ip);
  if (family === 0) return true;
  return PRIVATE.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'cookie',
  'connection',
  'transfer-encoding',
]);
const MAX_RESPONSE = 64 * 1024;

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

function fillDeep(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') return fillFields(value, values);
  if (Array.isArray(value)) return value.map((v) => fillDeep(v, values));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillDeep(v, values)]));
  }
  return value;
}

export function registerWebRequestAction(
  registry: ActionRegistry,
  deps: WebRequestDeps = {},
): ActionRegistry {
  const doFetch = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? defaultLookup;
  return registry.register({
    name: 'web_request',
    label: 'Send to a web address',
    description: 'Call another app (its API or webhook) with details of the contact.',
    params,
    run: async ({ ctx, contactId, stepKey }, p) => {
      const values = fieldValues(
        ctx,
        getContact(ctx, contactId),
        getSettings(ctx)?.businessName ?? '',
      );
      const encoded = Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, encodeURIComponent(v)]),
      );
      const url = new URL(fillFields(p.url, encoded));
      if (url.protocol !== 'https:') throw new SamError('VALIDATION', 'Only https:// addresses');
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(host) === 0 ? await lookup(host) : [host];
      if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        throw new SamError('VALIDATION', `${url.hostname} is not a public internet address`);
      }
      const method = p.method ?? (p.body === undefined ? 'GET' : 'POST');
      const res = await doFetch(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'User-Agent': 'SAM-Workflow/1',
          'Idempotency-Key': stepKey,
          ...(p.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(p.headers ?? {}),
        },
        ...(p.body === undefined || method === 'GET'
          ? {}
          : { body: JSON.stringify(fillDeep(p.body, values)) }),
      });
      const buf = new Uint8Array(await res.arrayBuffer()).slice(0, MAX_RESPONSE);
      const text = new TextDecoder().decode(buf);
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

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { SamError } from '../errors.js';

/**
 * Web requests to addresses people type in. Only the public internet is reachable, never the
 * business's own router, printer or other local machines. The name is looked up once, every
 * address it has is checked, and the connection goes to exactly those addresses, so a name
 * that changes between the check and the connection (DNS rebinding) gains nothing.
 */
export interface PublicFetchDeps {
  /** Replaces the network (tests); the address is still checked first. */
  fetch?: typeof fetch;
  /** Looks up the IP addresses of a host name. */
  lookup?: (host: string) => Promise<string[]>;
}

// Two lists: in one, the rule for IPv4 inside IPv6 would match every IPv4 address.
const PRIVATE_4 = new BlockList();
const PRIVATE_6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE_4.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  // Unspecified, loopback and every form that carries an IPv4 address inside it.
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE_6.addSubnet(net, bits, 'ipv6');
}

/** True for loopback, private, link-local and other addresses that aren't the public internet. */
export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped !== undefined) return isPrivateAddress(mapped);
  const family = isIP(ip);
  if (family === 0) return true;
  return family === 4 ? PRIVATE_4.check(ip, 'ipv4') : PRIVATE_6.check(ip, 'ipv6');
}

const systemLookup = async (host: string) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

/** The addresses of a url's host, or an error unless every one is on the public internet. */
export async function publicAddresses(url: URL, lookup = systemLookup): Promise<string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) === 0 ? await lookup(host) : [host];
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new SamError('VALIDATION', `${url.hostname} is not a public internet address`);
  }
  return addresses;
}

export interface PinnedInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: AbortSignal;
}

/** One request that connects only to `addresses`, whatever the name says by now. */
export function pinnedFetch(url: URL, addresses: string[], init: PinnedInit): Promise<Response> {
  const answers = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_host, options, done) => {
    const [first] = answers;
    if (options.all === true) done(null, answers);
    else done(null, first?.address ?? '', first?.family);
  };
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: init.method ?? 'GET',
        // Its own connection: a kept one may have been opened to another address.
        agent: false,
        lookup,
        headers: {
          'Accept-Encoding': 'identity',
          ...init.headers,
          ...(init.body === undefined
            ? {}
            : { 'Content-Length': String(Buffer.byteLength(init.body)) }),
        },
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          headers.append(res.rawHeaders[i] ?? '', res.rawHeaders[i + 1] ?? '');
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        try {
          const body = empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          // An answer outside HTTP's own rules, such as status 999.
          res.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

/** Checks the address, then makes one request to it. Redirects are returned, not followed. */
export async function publicFetch(
  url: URL,
  init: PinnedInit,
  deps: PublicFetchDeps = {},
): Promise<Response> {
  if (!/^https?:$/.test(url.protocol)) {
    throw new SamError('VALIDATION', 'Only http:// and https:// addresses');
  }
  const addresses = await publicAddresses(url, deps.lookup);
  return deps.fetch === undefined
    ? pinnedFetch(url, addresses, init)
    : deps.fetch(url, { ...init, redirect: 'manual' });
}

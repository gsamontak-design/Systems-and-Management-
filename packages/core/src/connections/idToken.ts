import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { askOutside, row, rowsOf, text, type OutsideDeps, type Row } from './outsideCall.js';

/**
 * Checks the proof Google or Microsoft gives about who signed in (an "ID token"): signed with
 * one of the provider's own keys, made for this business's app and for this one sign-in, and
 * still valid. Anything else is refused.
 */
export type Provider = 'google' | 'microsoft';

export interface Person {
  /** The provider's lasting name for the account. */
  subject: string;
  email: string;
  /** The provider vouches that this address belongs to this account. */
  verified: boolean;
  /** The company directory (Microsoft) or domain (Google) it belongs to; null for a person's own. */
  company: string | null;
}

/** The directory every personal Microsoft account is in. */
export const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const SKEW_S = 300;
const KEEP_KEYS_MS = 3_600_000;

const refused = (why: string) =>
  new SamError('UNAUTHORIZED', `That sign-in could not be checked: ${why}. Please try again.`);

const keyCache = new Map<string, { until: number; keys: Row[] }>();

async function keyFor(ctx: Ctx, url: string, kid: string, deps: OutsideDeps): Promise<Row> {
  const now = ctx.now().getTime();
  const saved = keyCache.get(url);
  const known = saved !== undefined && saved.until > now ? saved.keys : [];
  const hit = known.find((k) => k.kid === kid);
  if (hit !== undefined) return hit;
  // Providers change their keys now and then, so an unknown one means looking again.
  const answer = await askOutside('The sign-in service', url, {}, deps);
  const keys = rowsOf(answer.body.keys);
  if (answer.status === 200) keyCache.set(url, { until: now + KEEP_KEYS_MS, keys });
  const found = keys.find((k) => k.kid === kid);
  if (found === undefined) throw refused('its signature is not from a known key');
  return found;
}

const part = (s: string | undefined): Row => {
  try {
    return row(JSON.parse(Buffer.from(s ?? '', 'base64url').toString('utf8')));
  } catch {
    throw refused('it is damaged');
  }
};

export async function checkIdToken(
  ctx: Ctx,
  provider: Provider,
  token: unknown,
  want: { clientId: string; nonce: string; tenant: string },
  deps: OutsideDeps = {},
): Promise<Person> {
  const pieces = typeof token === 'string' && token.length < 20_000 ? token.split('.') : [];
  if (pieces.length !== 3) throw refused('the answer has no proof in it');
  const [head, body, signature] = pieces;
  const header = part(head);
  const claims = part(body);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') {
    throw refused('it is signed in a way SAM does not accept');
  }
  const tid = text(claims.tid) ?? '';
  if (provider === 'microsoft' && !/^[0-9a-f-]{36}$/i.test(tid))
    throw refused('it names no company');
  const key = await keyFor(
    ctx,
    provider === 'google'
      ? 'https://www.googleapis.com/oauth2/v3/certs'
      : `https://login.microsoftonline.com/${encodeURIComponent(want.tenant)}/discovery/v2.0/keys`,
    header.kid,
    deps,
  );
  let genuine = false;
  try {
    genuine =
      key.kty === 'RSA' &&
      verify(
        'RSA-SHA256',
        Buffer.from(`${head ?? ''}.${body ?? ''}`),
        createPublicKey({ key: key as JsonWebKey, format: 'jwk' }),
        Buffer.from(signature ?? '', 'base64url'),
      );
  } catch {
    // A key that can't be read proves nothing.
  }
  if (!genuine) throw refused('its signature is wrong');

  const issuers =
    provider === 'google'
      ? ['https://accounts.google.com', 'accounts.google.com']
      : [`https://login.microsoftonline.com/${tid}/v2.0`];
  if (!issuers.includes(text(claims.iss) ?? '')) throw refused('it comes from somebody else');
  if (claims.aud !== want.clientId) throw refused('it was made for another app');
  if (claims.nonce !== want.nonce) throw refused('it belongs to another sign-in');
  const now = Math.floor(ctx.now().getTime() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < now) throw refused('it has run out');
  if (typeof claims.iat !== 'number' || claims.iat - SKEW_S > now) {
    throw refused('it is from the future. Check this computer’s clock');
  }
  // A fixed company: nobody from another one gets in, whatever the web page said.
  if (
    provider === 'microsoft' &&
    /^[0-9a-f-]{36}$/i.test(want.tenant) &&
    tid.toLowerCase() !== want.tenant.toLowerCase()
  ) {
    throw refused('that account belongs to another company');
  }
  const subject = provider === 'google' ? text(claims.sub) : (text(claims.oid) ?? text(claims.sub));
  const email = (text(claims.email) ?? text(claims.preferred_username) ?? '').toLowerCase();
  if (subject === null) throw refused('it names nobody');
  if (provider === 'google') {
    const domain = text(claims.hd)?.toLowerCase() ?? null;
    return {
      subject,
      email,
      // Google only vouches for its own addresses and those of the company it manages.
      verified:
        claims.email_verified === true &&
        (email.endsWith('@gmail.com') || (domain !== null && email.endsWith(`@${domain}`))),
      company: domain,
    };
  }
  const personal = tid === PERSONAL_TENANT;
  const login = (text(claims.preferred_username) ?? '').toLowerCase();
  const guest = text(claims.idp) !== null && claims.idp !== claims.iss;
  return {
    subject: `${tid}/${subject}`,
    email: login.includes('@') ? login : email,
    // The "email" of a Microsoft account can be typed in by anyone; the sign-in name of
    // someone in the company's own directory can't. Guests are vouched for by somebody else.
    verified: !personal && !guest && login.includes('@') && !login.includes('#ext#'),
    company: personal ? null : tid,
  };
}

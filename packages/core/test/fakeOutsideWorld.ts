import { createHash, generateKeyPairSync, sign } from 'node:crypto';

/**
 * Stand-ins for Google, Microsoft, Zoom and a CalDAV server, close to how the real ones answer.
 * Nothing in the tests ever reaches the internet.
 */
type Json = Record<string, unknown>;
export interface Someone {
  sub: string;
  email: string;
  claims?: Json;
  /** Google: the boxes left unticked. */
  untick?: string[];
}
export const TENANT = '11111111-2222-4333-8444-555555555555';
export const GOOGLE_APP = { clientId: '123-abc.apps.googleusercontent.com', secret: 'GOCSPX-test' };
export const MICROSOFT_APP = { clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', tenant: TENANT };

const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
let worlds = 0;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export type Handler = (
  url: URL,
  init: { method: string; headers: Headers; body: string },
) => Response | undefined;
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export function outsideWorld(now: () => Date) {
  const kid = `key-${String((worlds += 1))}`;
  interface Grant {
    who: Someone;
    scopes: string[];
    challenge: string;
    nonce: string;
    redirect: string;
    clientId: string;
    google: boolean;
  }
  const codes = new Map<string, Grant>();
  const refreshes = new Map<string, Grant>();
  const access = new Map<string, { who: Someone; scopes: string[] }>();
  const calls: { method: string; url: string; body: string; token: string | null }[] = [];
  const handlers: Handler[] = [];
  let n = 0;
  const world = {
    calls,
    handlers,
    /** Set to break things. */
    down: false,
    wrongKey: false,
    claims: {} as Json,
    lifetime: 3600,
    refuseRefresh: null as string | null,
    refreshed: 0,
    revoked: [] as string[],
    whoHas: (token: string | null) => access.get(token ?? ''),
    /** What the browser does on the provider's page; gives back the address it returns to. */
    signIn(address: string, who: Someone): URL {
      const url = new URL(address);
      const q = url.searchParams;
      const google = url.host === 'accounts.google.com';
      if (!google && url.host !== 'login.microsoftonline.com')
        throw new Error(`where? ${url.host}`);
      const code = `code-${String((n += 1))}`;
      codes.set(code, {
        who,
        scopes: (q.get('scope') ?? '').split(' ').filter((s) => !(who.untick ?? []).includes(s)),
        challenge: q.get('code_challenge') ?? '',
        nonce: q.get('nonce') ?? '',
        redirect: q.get('redirect_uri') ?? '',
        clientId: q.get('client_id') ?? '',
        google,
      });
      const back = new URL(q.get('redirect_uri') ?? '');
      back.searchParams.set('state', q.get('state') ?? '');
      back.searchParams.set('code', code);
      return back;
    },
    idToken(g: Grant): string {
      const at = Math.floor(now().getTime() / 1000);
      const claims = {
        aud: g.clientId,
        nonce: g.nonce,
        iat: at,
        exp: at + 3600,
        ...(g.google
          ? {
              iss: 'https://accounts.google.com',
              sub: g.who.sub,
              email: g.who.email,
              email_verified: true,
              ...(g.who.email.endsWith('@gmail.com') ? {} : { hd: g.who.email.split('@')[1] }),
            }
          : {
              iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
              tid: TENANT,
              oid: g.who.sub,
              sub: `app-${g.who.sub}`,
              preferred_username: g.who.email,
            }),
        ...g.who.claims,
        ...world.claims,
      };
      const head = `${b64({ alg: 'RS256', kid })}.${b64(claims)}`;
      const key = world.wrongKey ? other.privateKey : pair.privateKey;
      return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
    },
    fetch: ((input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init.headers);
      const body = typeof init.body === 'string' ? init.body : '';
      const method = init.method ?? 'GET';
      const token = headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
      calls.push({ method, url: url.href, body, token });
      if (world.down) return Promise.reject(new Error('ENOTFOUND'));
      for (const h of handlers) {
        const r = h(url, { method, headers, body });
        if (r !== undefined) return Promise.resolve(r);
      }
      return Promise.resolve(signInServer(url, new URLSearchParams(body)));
    }) as typeof fetch,
  };

  function give(g: Grant, wanted: string[]): Json {
    // Microsoft: one key only opens one of its services.
    const hosts = new Set(wanted.filter((s) => s.startsWith('https:')).map((s) => new URL(s).host));
    if (!g.google && hosts.size > 1) return { error: 'invalid_request' };
    const token = `access-${String((n += 1))}`;
    const refresh = `refresh-${String((n += 1))}`;
    access.set(token, { who: g.who, scopes: wanted });
    refreshes.set(refresh, g);
    return {
      access_token: token,
      expires_in: world.lifetime,
      scope: wanted.join(' '),
      refresh_token: refresh,
    };
  }

  function signInServer(url: URL, form: URLSearchParams): Response {
    if (url.pathname.endsWith('/certs') || url.pathname.endsWith('/keys')) {
      return json({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig' }] });
    }
    if (url.pathname === '/revoke') {
      world.revoked.push(form.get('token') ?? '');
      return json({});
    }
    if (!url.pathname.endsWith('/token')) return json({ error: { message: 'no such page' } }, 404);
    const google = url.host === 'oauth2.googleapis.com';
    if (form.get('grant_type') === 'refresh_token') {
      const g = refreshes.get(form.get('refresh_token') ?? '');
      if (g === undefined || world.refuseRefresh !== null) {
        return json({ error: world.refuseRefresh ?? 'invalid_grant' }, 400);
      }
      world.refreshed += 1;
      const answer = give(g, google ? g.scopes : (form.get('scope') ?? '').split(' '));
      if (google) delete answer.refresh_token;
      else refreshes.delete(form.get('refresh_token') ?? '');
      return json(answer);
    }
    const g = codes.get(form.get('code') ?? '');
    codes.delete(form.get('code') ?? '');
    if (
      form.get('redirect_uri') !== g?.redirect ||
      createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url') !== g.challenge
    ) {
      return json({ error: 'invalid_grant', error_description: 'Bad code' }, 400);
    }
    if (google ? form.get('client_secret') !== GOOGLE_APP.secret : form.has('client_secret')) {
      return json({ error: 'invalid_client' }, 401);
    }
    const lasting = g.scopes.some((s) => s.startsWith('https:'));
    const answer = give(g, google ? g.scopes : (form.get('scope') ?? '').split(' '));
    if (!lasting) delete answer.refresh_token;
    return json({ ...answer, id_token: world.idToken(g) });
  }
  return world;
}
export type World = ReturnType<typeof outsideWorld>;

import {
  AI_SCOPES,
  aiClientFromDocument,
  askToConnect,
  audit,
  connectAnswer,
  getDoor,
  isSamError,
  keysForCode,
  knownAiClient,
  letInAi,
  publicFetch,
  redirectFits,
  registerAiClient,
  renewKeys,
  SamError,
  type AiClient,
  type Ctx,
} from '@sam/core';
import { answerMcpRequest } from '@sam/mcp';
import type { AppOptions } from './api.js';

/** A request the relay passed on, and what it should answer. The relay adds nothing to either. */
export interface PassedOn {
  method: string;
  /** Inside the site, e.g. "/connect/token". */
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
}
export interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Answer => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
const page = (status: number, inner: string, head = ''): Answer => ({
  status,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}<title>Connect to SAM</title><style>body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:10vh auto;padding:0 16px;color:#222}.c{font:600 2rem ui-monospace,monospace;letter-spacing:.1em}</style></head><body><main>${inner}</main></body></html>`,
});

/** The app's own description of itself, from the address that is its id. */
async function clientOf(ctx: Ctx, options: AppOptions, id: string): Promise<AiClient> {
  const known = knownAiClient(ctx, id);
  if (known !== null) return known;
  let url: URL | null = null;
  try {
    url = new URL(id);
  } catch {
    // Said below.
  }
  if (url?.protocol !== 'https:' || url.pathname === '/' || id.length > 500 || url.hash !== '') {
    throw new SamError('VALIDATION', 'SAM does not know this app');
  }
  const res = await publicFetch(
    url,
    {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    },
    options.fetch === undefined ? {} : { fetch: options.fetch },
  );
  const text = res.ok ? await res.text() : '';
  if (text === '' || text.length > 20_000) {
    throw new SamError('VALIDATION', 'The app’s description could not be read');
  }
  try {
    return aiClientFromDocument(id, JSON.parse(text));
  } catch (error) {
    if (isSamError(error)) throw error;
    throw new SamError('VALIDATION', 'The app’s description could not be read', { cause: error });
  }
}

const oauthError = (error: string, description: string, status = 400) =>
  answer(status, { error, error_description: description });

/** Answers online AI apps. `base` is the site's public address, "https://relay.../s/<site>". */
export async function answerAi(
  ctx: Ctx,
  options: AppOptions,
  base: string,
  r: PassedOn,
): Promise<Answer> {
  const issuer = `${base}/connect`;
  const resource = `${issuer}/mcp`;
  const metadata = `${new URL(base).origin}/.well-known/oauth-protected-resource${new URL(resource).pathname}`;
  if (!getDoor(ctx, 'ai').open) return answer(404, { error: 'not_found' });
  const query = new URLSearchParams(r.query);
  const form = new URLSearchParams(r.body);
  switch (`${r.method} ${r.path}`) {
    case 'GET /connect/.well-known/oauth-protected-resource':
      return answer(200, {
        resource,
        authorization_servers: [issuer],
        scopes_supported: Object.values(AI_SCOPES),
        bearer_methods_supported: ['header'],
        resource_name: 'SAM',
      });
    case 'GET /connect/.well-known/oauth-authorization-server':
    case 'GET /connect/.well-known/openid-configuration':
      return answer(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: Object.values(AI_SCOPES),
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    case 'POST /connect/register':
      try {
        const c = registerAiClient(ctx, JSON.parse(r.body));
        return answer(201, {
          client_id: c.id,
          client_name: c.name,
          redirect_uris: c.redirectUris,
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        });
      } catch {
        return oauthError('invalid_client_metadata', 'Needs redirect_uris with https addresses');
      }
    case 'GET /connect/authorize':
      return authorize(ctx, options, issuer, resource, query);
    case 'GET /connect/wait': {
      const a = connectAnswer(ctx, query.get('id') ?? '', issuer);
      if (a.state === 'go') return { status: 302, headers: { location: a.to }, body: '' };
      if (a.state === 'over') {
        return page(410, '<h1>This took too long</h1><p>Start again in the AI app.</p>');
      }
      return page(
        200,
        `<h1>Let ${escape(a.name)} into SAM?</h1><p>If you started this yourself, open SAM, go to Settings, then Phones and other computers, and type this code:</p><p class="c">${a.shown}</p><p>This page goes on by itself. Never type a code somebody sent you, and never type your SAM password on a page like this.</p>`,
        '<meta http-equiv="refresh" content="4">',
      );
    }
    case 'POST /connect/token': {
      const kind = form.get('grant_type');
      try {
        if (kind === 'authorization_code') {
          return answer(
            200,
            keysForCode(ctx, {
              code: form.get('code') ?? '',
              verifier: form.get('code_verifier') ?? '',
              clientId: form.get('client_id') ?? '',
              redirectUri: form.get('redirect_uri'),
              resource: form.get('resource'),
            }),
          );
        }
        if (kind === 'refresh_token') {
          return answer(
            200,
            renewKeys(ctx, form.get('refresh_token') ?? '', form.get('client_id') ?? ''),
          );
        }
      } catch (error) {
        if (!isSamError(error)) throw error;
        return oauthError('invalid_grant', error.message);
      }
      return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token');
    }
  }
  if (r.path !== '/connect/mcp') return answer(404, { error: 'not_found' });

  let who;
  try {
    who = letInAi(ctx, /^Bearer\s+(\S+)$/i.exec(r.headers.authorization ?? '')?.[1], resource);
  } catch (error) {
    if (!isSamError(error)) throw error;
    return answer(
      401,
      { error: 'invalid_token' },
      {
        'www-authenticate': `Bearer resource_metadata="${metadata}", scope="${AI_SCOPES.read}"`,
      },
    );
  }
  const { headers } = r;
  audit(
    { ...ctx, actor: { kind: 'mcp', id: who.user.id, name: `${who.name} for ${who.user.name}` } },
    {
      action: 'outside_ai.asked',
      objectType: 'outside_ai_app',
      objectId: who.appId,
      summary: `${who.name} asked SAM: ${whatIsAsked(r.body)}`,
    },
  );
  const { appId } = who;
  const token = headers.authorization?.slice('Bearer '.length).trim();
  const res = await answerMcpRequest(
    {
      ctx,
      user: who.user,
      check: () => letInAi(ctx, token, resource).user,
      writes: who.changes ? 'approve' : 'off',
      // Two apps can call themselves the same.
      clientName: `${who.name} (online, ${appId.slice(-4)})`,
      ...(options.registry === undefined ? {} : { registry: options.registry }),
    },
    new Request(resource, {
      method: r.method,
      headers: Object.fromEntries(Object.entries(headers).filter(([k]) => k !== 'authorization')),
      ...(r.method === 'GET' || r.method === 'HEAD' ? {} : { body: r.body }),
    }),
  );
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    body: await res.text(),
  };
}

/** "tools/call find_contacts", for the activity log. What it asked about is not kept. */
function whatIsAsked(body: string): string {
  try {
    const m = JSON.parse(body) as { method?: unknown; params?: { name?: unknown } };
    const tool = m.method === 'tools/call' ? ` ${String(m.params?.name)}` : '';
    return `${String(m.method)}${tool}`.replace(/[^\w/ .-]/g, '').slice(0, 100);
  } catch {
    return 'something it could not read';
  }
}

async function authorize(
  ctx: Ctx,
  options: AppOptions,
  issuer: string,
  resource: string,
  q: URLSearchParams,
): Promise<Answer> {
  const bad = (why: string) => page(400, `<h1>This link does not work</h1><p>${escape(why)}</p>`);
  let client: AiClient;
  try {
    client = await clientOf(ctx, options, q.get('client_id') ?? '');
  } catch (error) {
    return bad(isSamError(error) ? error.message : 'SAM could not find out which app this is.');
  }
  // Nobody is ever sent to an address the app has not registered, also not with an error.
  const back = q.get('redirect_uri') ?? '';
  if (!redirectFits(client, back)) return bad('The app wants to return to an unknown address.');
  const state = q.get('state');
  const refuse = (error: string): Answer => {
    const to = new URL(back);
    to.searchParams.set('error', error);
    if (state !== null) to.searchParams.set('state', state);
    to.searchParams.set('iss', issuer);
    return { status: 302, headers: { location: to.href }, body: '' };
  };
  const challenge = q.get('code_challenge') ?? '';
  if (q.get('response_type') !== 'code') return refuse('unsupported_response_type');
  if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) {
    return refuse('invalid_request');
  }
  if ((q.get('resource') ?? resource) !== resource) return refuse('invalid_target');
  try {
    const { id } = askToConnect(ctx, client, {
      redirectUri: back,
      challenge,
      state,
      resource,
      scope: q.get('scope') ?? '',
    });
    return { status: 302, headers: { location: `${issuer}/wait?id=${id}` }, body: '' };
  } catch (error) {
    if (!isSamError(error, 'RATE_LIMITED')) throw error;
    return refuse('temporarily_unavailable');
  }
}

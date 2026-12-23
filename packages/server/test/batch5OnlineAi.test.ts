import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createContact, getContact, listAudit, setAiStopped, setUserDisabled } from '@sam/core';
import { appWithRelay, RELAY } from './batch5Relay.kit.js';

type Kit = Awaited<ReturnType<typeof appWithRelay>>;
const kits: Kit[] = [];
afterEach(async () => {
  await Promise.all(kits.splice(0).map((k) => k.app.stop()));
});
async function kit(settings: object | null = {}) {
  const k = await appWithRelay();
  kits.push(k);
  if (settings !== null) await k.call('openOutsideDoor', { door: 'ai', settings });
  return k;
}

const BACK = 'https://claude.example/api/callback';
const verifier = 'v'.repeat(64);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const form = (v: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(v).toString(),
});

/** An online AI app that knows only SAM's address, and finds the rest as the standard says. */
async function app(k: Kit, call: Kit['call'] = k.call, answer: object = { allow: true }) {
  const address = `${k.base}/connect/mcp`;
  const first = await k.net(address, { method: 'POST', body: '{}' });
  expect(first.status).toBe(401);
  const where = /resource_metadata="([^"]+)", scope="sam\.read"/.exec(
    first.headers.get('www-authenticate') ?? '',
  )?.[1];
  const resource = (await (await k.net(where ?? '')).json()) as Record<string, string[]>;
  expect(resource).toMatchObject({ resource: address });
  const issuer = resource.authorization_servers?.[0] ?? '';
  const found = await k.net(
    `${RELAY}/.well-known/oauth-authorization-server${new URL(issuer).pathname}`,
  );
  const server = (await found.json()) as Record<string, string>;
  expect(server.issuer).toBe(issuer);
  const registered = await k.net(server.registration_endpoint ?? '', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: [BACK] }),
  });
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };
  const ask = async (more: Record<string, string> = {}) => {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: BACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: address,
      ...more,
    });
    return k.net(`${server.authorization_endpoint ?? ''}?${q.toString()}`);
  };
  const waiting = (await ask()).headers.get('location') ?? '';
  const page = await k.net(waiting);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  const html = await page.text();
  expect(html).toContain('Claude &#60;b&#62;');
  const code = /class="c">([A-Z0-9-]+)</.exec(html)?.[1] ?? '';
  expect(await call('outsideAiRequest', { code })).toMatchObject({
    name: 'Claude <b>',
    returnsTo: 'claude.example',
  });
  await call('answerOutsideAi', { code, ...answer });
  const back = new URL((await k.net(waiting)).headers.get('location') ?? '');
  const token = (v: Record<string, string>) =>
    k.net(server.token_endpoint ?? '', form({ client_id, ...v }));
  const swap = () =>
    token({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') ?? '',
      code_verifier: verifier,
      redirect_uri: BACK,
      resource: address,
    });
  const mcp = async (access: string, method: string, params: object = {}) => {
    const res = await k.net(address, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${access}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    const json = /^data: (.+)$/m.exec(text)?.[1] ?? text;
    return { status: res.status, body: JSON.parse(json) as { result?: never; error?: string } };
  };
  return { ask, back, swap, token, mcp, address, issuer };
}

describe('online AI apps through the relay', () => {
  it('off: nothing of it can be found', async () => {
    const k = await kit(null);
    for (const url of [
      `${k.base}/connect/mcp`,
      `${k.base}/connect/authorize`,
      `${RELAY}/.well-known/oauth-protected-resource/s/${k.siteId}/connect/mcp`,
    ])
      expect((await k.net(url)).status, url).toBe(404);
  });

  it('are let in by a person, read only, and every request is written down', async () => {
    const k = await kit({ changes: false });
    createContact(k.ctx, { firstName: 'Zoe', email: 'zoe@private.example' });
    const a = await app(k, k.call, { allow: true, changes: true });
    expect(a.back.searchParams.get('state')).toBe('xyz');
    expect(a.back.searchParams.get('iss')).toBe(a.issuer);
    const keys = (await (await a.swap()).json()) as { access_token: string; scope: string };
    expect(keys.scope).toBe('sam.read');
    const { body } = await a.mcp(keys.access_token, 'tools/list');
    const tools = (
      body.result as unknown as {
        tools: { name: string; annotations: { readOnlyHint: boolean } }[];
      }
    ).tools;
    expect(tools.length).toBeGreaterThan(3);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    const found = await a.mcp(keys.access_token, 'tools/call', {
      name: 'find_contacts',
      arguments: { search: 'Zoe' },
    });
    expect(JSON.stringify(found.body)).toContain('Zoe');
    const log = listAudit(k.ctx).items.find((x) => x.action === 'outside_ai.asked');
    expect(log?.summary).toBe('Claude <b> asked SAM: tools/call find_contacts');
    // The stop button for all AI covers it.
    setAiStopped(k.ctx, true);
    const stopped = await a.mcp(keys.access_token, 'tools/call', {
      name: 'find_contacts',
      arguments: { search: 'Zoe' },
    });
    expect(JSON.stringify(stopped.body)).not.toContain('zoe@');
  });

  it('may ask for changes when allowed, which wait for a person', async () => {
    const k = await kit({ changes: true });
    const zoe = createContact(k.ctx, { firstName: 'Zoe' });
    const a = await app(k, k.call, { allow: true, changes: true });
    const keys = (await (await a.swap()).json()) as { access_token: string };
    const r = await a.mcp(keys.access_token, 'tools/call', {
      name: 'add_note',
      arguments: { contact: 'Zoe', text: 'Likes roses' },
    });
    expect(JSON.stringify(r.body)).toContain('Nothing has changed yet');
    const { items } = await k.call<{ items: { requestedBy: string }[] }>('pendingChanges', {
      status: 'waiting',
    });
    expect(items[0]?.requestedBy).toMatch(/^Claude <b> \(online, .{4}\)$/);
    expect(getContact(k.ctx, zoe.id).firstName).toBe('Zoe');
  });

  it('stop at once when cut off, when the person leaves and when the door closes', async () => {
    const k = await kit();
    const keysOf = async (call: Kit['call']) => {
      const a = await app(k, call);
      const { access_token } = (await (await a.swap()).json()) as { access_token: string };
      expect((await a.mcp(access_token, 'tools/list')).status).toBe(200);
      return async () => (await a.mcp(access_token, 'tools/list')).status;
    };
    const one = await keysOf(k.call);
    const { aiApps } = await k.call<{ aiApps: { id: string }[] }>('outsideMine');
    await k.call('cutOffOutsideAi', { id: aiApps[0]?.id });
    expect(await one()).toBe(401);
    const ben = await k.teammate('staff');
    const two = await keysOf(ben.call);
    setUserDisabled(k.ctx, ben.user.id, true);
    expect(await two()).toBe(401);
    const three = await keysOf(k.call);
    await k.call('closeOutsideDoor', { door: 'ai' });
    expect(await three()).toBe(404);
  });

  it('refuse wrong requests, and never send anyone to an unknown address', async () => {
    const k = await kit();
    const a = await app(k, k.call, { allow: false });
    expect(a.back.searchParams.get('error')).toBe('access_denied');
    expect((await a.swap()).status).toBe(400);
    const evil = await a.ask({ redirect_uri: 'https://evil.example/' });
    expect([evil.status, evil.headers.get('location')]).toEqual([400, null]);
    expect((await a.ask({ client_id: 'made up' })).status).toBe(400);
    // An id that is an address inside this network is not looked at.
    expect((await a.ask({ client_id: 'https://127.0.0.1/app.json' })).status).toBe(400);
    for (const [more, error] of [
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ resource: 'https://other.example' }, 'invalid_target'],
    ] as const) {
      const to = new URL((await a.ask(more)).headers.get('location') ?? '');
      expect([to.origin, to.searchParams.get('error')]).toEqual(['https://claude.example', error]);
    }
    expect((await a.token({ grant_type: 'password' })).status).toBe(400);
    expect((await a.token({ grant_type: 'refresh_token', refresh_token: 'x' })).status).toBe(400);
    expect((await k.net(`${k.base}/connect/wait?id=x`)).status).toBe(410);
    expect((await k.net(`${k.base}/connect/other`)).status).toBe(404);
    const bad = await k.net(`${k.base}/connect/register`, { method: 'POST', body: '{}' });
    expect(bad.status).toBe(400);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import {
  disconnectOwnAccount,
  finishOwnFlow,
  getOwnAccount,
  listOwnAccounts,
  ownAccessToken,
  ownApps,
  ownFlowStatus,
  removeOwnApp,
  saveOwnApp,
  startOwnFlow,
  type OwnUse,
  type Provider,
} from '../src/index.js';
import { askOutside, fetchOutside, outsideProblem } from '../src/connections/outsideCall.js';
import { PERSONAL_TENANT } from '../src/connections/idToken.js';
import {
  GOOGLE_APP,
  json,
  MICROSOFT_APP,
  outsideWorld,
  type Someone,
  type World,
} from './fakeOutsideWorld.js';
import { makeCtx, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let world: World;
beforeEach(() => {
  ctx = makeCtx();
  world = outsideWorld(ctx.now);
  saveOwnApp(ctx, 'google', GOOGLE_APP);
  saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
});
const origin = 'http://127.0.0.1:4321';
const ann: Someone = { sub: 'ann-1', email: 'ann@bloom.example' };
const back = (url: URL) => ({
  state: url.searchParams.get('state'),
  code: url.searchParams.get('code'),
  error: null,
});

async function connect(provider: Provider, uses: OwnUse[], who = ann, accountId?: string) {
  const start = startOwnFlow(ctx, {
    provider,
    origin,
    uses,
    ...(accountId === undefined ? {} : { accountId }),
  });
  const done = await finishOwnFlow(ctx, back(world.signIn(start.url, who)), world);
  return { start, done, status: ownFlowStatus(ctx, start.ticket) };
}

describe('signing in through the business’s own app', () => {
  it('connects Google with only the permissions asked for, and keeps the keys sealed away', async () => {
    const { start, done, status } = await connect('google', ['mail', 'files']);
    const asked = new URL(start.url).searchParams;
    expect(asked.get('redirect_uri')).toBe('http://127.0.0.1:4321/own-sign-in');
    expect(asked.get('code_challenge_method')).toBe('S256');
    expect(asked.get('access_type')).toBe('offline');
    expect(asked.get('scope')).toBe(
      'openid email profile https://mail.google.com/ https://www.googleapis.com/auth/drive.readonly',
    );
    expect(done).toEqual({ ok: true, message: 'Your Google account is connected.' });
    expect(status).toMatchObject({ state: 'connected', missing: [] });
    expect(listOwnAccounts(ctx)).toMatchObject([
      { provider: 'google', email: 'ann@bloom.example', uses: ['mail', 'files'], problem: null },
    ]);
    expect(listOwnAccounts(ctx, 'calendar')).toEqual([]);
    // Nothing the screens get holds a key.
    expect(JSON.stringify([ownApps(ctx), status])).not.toMatch(/refresh-|access-|GOCSPX/);
  });

  it('asks Microsoft for one service at a time, without a secret, and keeps its newest key', async () => {
    const { start } = await connect('microsoft', ['mail', 'calendar']);
    expect(new URL(start.url).pathname).toContain(MICROSOFT_APP.tenant);
    expect(new URL(start.url).searchParams.get('redirect_uri')).toBe(
      'http://localhost:4321/own-sign-in',
    );
    const [account] = listOwnAccounts(ctx);
    const id = account?.id ?? '';
    const mail = await ownAccessToken(ctx, id, 'mail', world);
    expect(world.refreshed).toBe(0);
    const [a, b] = await Promise.all([
      ownAccessToken(ctx, id, 'calendar', world),
      ownAccessToken(ctx, id, 'calendar', world),
    ]);
    expect(a).toBe(b);
    expect(a).not.toBe(mail);
    expect(world.refreshed).toBe(1);
    expect(world.whoHas(a)?.scopes).toContain('https://graph.microsoft.com/Calendars.ReadWrite');
    ctx.advance(2 * 3_600_000);
    expect(await ownAccessToken(ctx, id, 'mail', world)).not.toBe(mail);
    expect(world.refreshed).toBe(2);
    await expect(ownAccessToken(ctx, id, 'files', world)).rejects.toThrow(/may not use/);
  });

  it('says plainly when Google’s 7 days for a test app are over, and works again after signing in', async () => {
    await connect('google', ['mail']);
    const id = listOwnAccounts(ctx)[0]?.id ?? '';
    ctx.advance(7 * 86_400_000);
    world.refuseRefresh = 'invalid_grant';
    await expect(ownAccessToken(ctx, id, 'mail', world)).rejects.toThrow(
      /every 7 days.*Publish app/,
    );
    const { calls } = world;
    const before = calls.length;
    await expect(ownAccessToken(ctx, id, 'mail', world)).rejects.toThrow(/Publish app/);
    // It does not keep knocking on Google's door.
    expect(calls.length).toBe(before);
    expect(getOwnAccount(ctx, id).problem).toMatch(/Testing/);
    world.refuseRefresh = null;
    const wrong = await connect('google', ['files'], { sub: 'bo', email: 'bo@bloom.example' }, id);
    expect(wrong.done).toMatchObject({
      ok: false,
      message: expect.stringMatching(/another account/) as string,
    });
    await connect('google', ['files'], ann, id);
    expect(getOwnAccount(ctx, id)).toMatchObject({ problem: null, uses: ['files', 'mail'] });
    expect(await ownAccessToken(ctx, id, 'mail', world)).toMatch(/^access-/);
  });

  it('keeps the account when the internet or the service is only down for a moment', async () => {
    await connect('microsoft', ['calendar']);
    const id = listOwnAccounts(ctx)[0]?.id ?? '';
    ctx.advance(2 * 3_600_000);
    world.down = true;
    await expect(ownAccessToken(ctx, id, 'calendar', world)).rejects.toThrow(
      /could not be reached/,
    );
    world.down = false;
    world.refuseRefresh = 'temporarily_unavailable';
    await expect(ownAccessToken(ctx, id, 'calendar', world)).rejects.toThrow(/answered 400/);
    world.refuseRefresh = 'invalid_client';
    await expect(ownAccessToken(ctx, id, 'calendar', world)).rejects.toThrow(/public client flows/);
    expect(getOwnAccount(ctx, id).problem).toBeNull();
    world.refuseRefresh = null;
    world.handlers.push((u) => (u.pathname.endsWith('/token') ? json({}) : undefined));
    await expect(ownAccessToken(ctx, id, 'calendar', world)).rejects.toThrow(/gave no key/);
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key LIKE 'own_account:%'").run();
    await expect(ownAccessToken(ctx, id, 'calendar', world)).rejects.toThrow(/can’t be opened/);
  });

  it('only believes a sign-in that began here, once, within ten minutes', async () => {
    const start = startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] });
    const url = world.signIn(start.url, ann);
    expect(ownFlowStatus(ctx, start.ticket)).toEqual({ state: 'waiting' });
    const waits = /not waiting any more/;
    const done = async (p: Parameters<typeof finishOwnFlow>[1]) =>
      (await finishOwnFlow(ctx, p, world)).message;
    expect(await done({ state: 'made-up', code: 'x', error: null })).toMatch(waits);
    expect(await done({ state: null, code: 'x', error: null })).toMatch(waits);
    const both = await Promise.all([done(back(url)), done(back(url))]);
    expect(both.filter((m) => m.includes('not waiting any more'))).toHaveLength(1);
    expect(await done(back(url))).toMatch(waits);
    const late = startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] });
    ctx.advance(11 * 60_000);
    expect(await done(back(world.signIn(late.url, ann)))).toMatch(waits);
    expect(ownFlowStatus(ctx, late.ticket)).toMatchObject({ state: 'failed' });
    const no = startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] });
    const state = new URL(no.url).searchParams.get('state');
    expect(await done({ state, code: null, error: 'access_denied' })).toMatch(/was not given/);
    const odd = startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] });
    const other = new URL(odd.url).searchParams.get('state');
    expect(await done({ state: other, code: null, error: '<b>x</b>' })).not.toContain('<b>');
    expect(await finishOwnFlow(ctx, { state: other, code: 'x', error: null }, world)).toMatchObject(
      {
        ok: false,
      },
    );
  });

  it('makes room for a new sign-in when somebody starts very many', () => {
    const first = startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] });
    for (let i = 0; i < 50; i++) startOwnFlow(ctx, { provider: 'google', origin, uses: null });
    expect(ownFlowStatus(ctx, first.ticket)).toMatchObject({ state: 'failed' });
  });

  it.each([
    ['a wrong signature', () => (world.wrongKey = true), /signature is wrong/],
    ['another app', () => (world.claims = { aud: 'other' }), /another app/],
    ['another sign-in', () => (world.claims = { nonce: 'other' }), /another sign-in/],
    ['another issuer', () => (world.claims = { iss: 'https://evil.example' }), /somebody else/],
    ['an old proof', () => (world.claims = { exp: 1 }), /run out/],
    ['a proof from the future', () => (world.claims = { iat: 9_999_999_999 }), /future/],
    ['nobody', () => (world.claims = { sub: '', oid: '' }), /names nobody/],
  ])('refuses %s', async (_what, breakIt, says) => {
    breakIt();
    const { done, status } = await connect('google', ['mail']);
    expect(done.ok).toBe(false);
    expect(done.message).toMatch(says);
    expect(status).toEqual({ state: 'failed', message: done.message });
    expect(listOwnAccounts(ctx)).toEqual([]);
  });

  it('refuses proofs that are damaged or signed in another way', async () => {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const proof = async (idToken: unknown) => {
      world.handlers.splice(0, world.handlers.length, (u) =>
        u.pathname === '/token'
          ? json({ access_token: 'a', refresh_token: 'r', scope: '', id_token: idToken })
          : undefined,
      );
      return (await connect('google', ['mail'])).done.message;
    };
    expect(await proof(undefined)).toMatch(/no proof/);
    expect(await proof('a.b.c')).toMatch(/damaged/);
    expect(await proof(`${b64({ alg: 'none', kid: 'x' })}.${b64({})}.`)).toMatch(/does not accept/);
    expect(await proof(`${b64({ alg: 'RS256', kid: 'unknown' })}.${b64({})}.x`)).toMatch(
      /known key/,
    );
  });

  it('keeps people of other companies out, and knows a personal Microsoft account', async () => {
    world.claims = {
      tid: '99999999-2222-4333-8444-555555555555',
      iss: 'https://login.microsoftonline.com/99999999-2222-4333-8444-555555555555/v2.0',
    };
    expect((await connect('microsoft', ['mail'])).done.message).toMatch(/another company/);
    world.claims = { tid: 'x' };
    expect((await connect('microsoft', ['mail'])).done.message).toMatch(/names no company/);
    saveOwnApp(ctx, 'microsoft', { clientId: MICROSOFT_APP.clientId, tenant: '' });
    world.claims = {
      tid: PERSONAL_TENANT,
      iss: `https://login.microsoftonline.com/${PERSONAL_TENANT}/v2.0`,
    };
    expect((await connect('microsoft', ['mail'])).done.ok).toBe(true);
    expect(listOwnAccounts(ctx)[0]?.personal).toBe(true);
  });

  it('notices boxes left unticked at Google', async () => {
    const drive = 'https://www.googleapis.com/auth/drive.readonly';
    const some = await connect('google', ['mail', 'files'], { ...ann, untick: [drive] });
    expect(some.status).toMatchObject({ state: 'connected', missing: ['files'] });
    expect(listOwnAccounts(ctx)[0]?.uses).toEqual(['mail']);
    const none = await connect('google', ['files'], {
      sub: 'b',
      email: 'b@x.example',
      untick: [drive],
    });
    expect(none.done.message).toMatch(/None of the boxes/);
  });

  it('takes the permission away at Google, forgets the keys, and says how to do it at Microsoft', async () => {
    await connect('google', ['mail']);
    await connect('microsoft', ['mail']);
    const id = (p: Provider) => listOwnAccounts(ctx).find((a) => a.provider === p)?.id ?? '';
    expect(() => removeOwnApp(ctx, 'google')).toThrow(/accounts first/);
    expect((await disconnectOwnAccount(ctx, id('google'), world)).note).toMatch(
      /took the permission/,
    );
    expect(world.revoked).toHaveLength(1);
    expect((await disconnectOwnAccount(ctx, id('microsoft'), world)).note).toMatch(/My Apps/);
    await connect('google', ['mail']);
    world.down = true;
    expect((await disconnectOwnAccount(ctx, id('google'), world)).note).toMatch(
      /could not be told/,
    );
    const left = ctx.db
      .prepare("SELECT 1 FROM workspace_meta WHERE key LIKE 'own_account:%'")
      .all();
    expect(left).toEqual([]);
    await expect(disconnectOwnAccount(ctx, 'gone', world)).rejects.toThrow(/not connected/);
    expect(removeOwnApp(ctx, 'google')[0]).toMatchObject({ clientId: null });
    expect(() => startOwnFlow(ctx, { provider: 'google', origin, uses: ['mail'] })).toThrow(
      /own Google app first/,
    );
  });

  it('checks what the owner types', () => {
    expect(() => saveOwnApp(ctx, 'google', { clientId: 'x', secret: 'long enough' })).toThrow(
      /googleusercontent/,
    );
    expect(() => saveOwnApp(ctx, 'microsoft', { clientId: 'x' })).toThrow(/36 characters/);
    expect(() => saveOwnApp(ctx, 'apple', {})).toThrow(/Google or Microsoft/);
    expect(() => startOwnFlow(ctx, { provider: 'google', origin, uses: [] })).toThrow(
      /choose what/,
    );
  });

  it('says so when the ID and secret do not belong together', async () => {
    saveOwnApp(ctx, 'google', { ...GOOGLE_APP, secret: 'another-secret' });
    expect((await connect('google', ['mail'])).done.message).toMatch(/Client ID and secret/);
  });

  it('refuses to renew an account with one of the other company', async () => {
    await connect('google', ['mail']);
    const accountId = listOwnAccounts(ctx)[0]?.id ?? '';
    expect(() =>
      startOwnFlow(ctx, { provider: 'microsoft', origin, uses: ['mail'], accountId }),
    ).toThrow(/other company/);
  });
});

describe('talking to outside services', () => {
  it('only goes to the addresses SAM knows, and never takes more than fits', async () => {
    await expect(askOutside('Google', 'https://evil.example/x', {}, world)).rejects.toThrow(
      /does not know/,
    );
    await expect(askOutside('Zoom', 'http://zoom.us/x', {}, world)).rejects.toThrow(
      /does not know/,
    );
    const huge = { fetch: () => Promise.resolve(new Response('x'.repeat(5 * 1024 * 1024 + 9))) };
    await expect(askOutside('Google', 'https://www.googleapis.com/x', {}, huge)).rejects.toThrow(
      /too much/,
    );
    const file = await fetchOutside('Google', 'https://www.googleapis.com/x', 10, {}, huge);
    expect(file.bytes.length).toBe(11);
  });
  it('turns an answer into one plain line', () => {
    const says = (status: number, body: Record<string, unknown>) =>
      outsideProblem('Zoom', { status, body }).message;
    expect(says(429, {})).toMatch(/slow down/);
    expect(says(500, {})).toBe('Zoom answered 500');
    expect(says(400, { message: 'one\ntwo' })).toBe('Zoom answered 400: one');
  });
});

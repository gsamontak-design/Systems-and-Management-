import { X509Certificate, createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  actorFor,
  aiClientFromDocument,
  answerAiRequest,
  askToConnect,
  authenticateAt,
  certificateFingerprint,
  closeDoor,
  confirmTwoStep,
  connectAnswer,
  createFirstOwner,
  createUser,
  cutOffAiApp,
  cutOffLeavers,
  cutOffPhone,
  doorOf,
  encryptPush,
  endOutsideSession,
  getDoor,
  keysForCode,
  knownAiClient,
  letInAi,
  listAudit,
  listDoors,
  listOutsideAiApps,
  listOutsideSessions,
  listPhones,
  lookAtAiRequest,
  loginFromOutside,
  networkCertificate,
  openDoor,
  redirectFits,
  registerAiClient,
  renewKeys,
  selfSignedCertificate,
  setUserDisabled,
  shutAfterRestore,
  startTwoStep,
  type Ctx,
  type User,
} from '../src/index.js';
import { totpCode, totpStep } from '../src/security/totp.js';
import { makeCtx, type TestCtx } from './helpers.js';
import { pairPhone } from './batch5Outside.phone.js';

const PASSWORD = 'correct horse battery';

function setup() {
  const base = makeCtx();
  const owner = createFirstOwner(base, { email: 'a@b.example', name: 'Ann', password: PASSWORD });
  const ctx: TestCtx = { ...base, actor: actorFor(owner) };
  const ben = createUser(ctx, {
    email: 'ben@b.example',
    name: 'Ben',
    role: 'staff',
    password: PASSWORD,
  });
  return { ctx, owner, ben };
}

const code = (secret: string, ctx: Ctx) => totpCode(secret, totpStep(ctx.now()));
function twoStep(ctx: TestCtx, user: User): string {
  const as = { ...ctx, actor: actorFor(user) };
  const { secret } = startTwoStep(as, user.id);
  confirmTwoStep(as, user.id, code(secret, ctx));
  ctx.advance(60_000);
  return secret;
}

describe('the ways in from outside', () => {
  it('are all closed at first, and only the owner opens them', () => {
    const { ctx, ben } = setup();
    expect(listDoors(ctx).map((d) => [d.door, d.open])).toEqual([
      ['network', false],
      ['elsewhere', false],
      ['phones', false],
      ['ai', false],
    ]);
    expect(() => openDoor({ ...ctx, actor: actorFor(ben) }, 'phones')).toThrow('Only an owner');
    expect(() => closeDoor({ ...ctx, actor: actorFor(ben) }, 'phones')).toThrow('Only an owner');
    expect(() => openDoor(ctx, 'network')).toThrow('Choose which network');
    expect(() => openDoor(ctx, 'elsewhere')).toThrow('Type the address');
    for (const bad of [
      'http://x.example.com',
      'localhost',
      '10.0.0.1',
      'a b',
      'https://u:p@x.example.com',
    ])
      expect(() => openDoor(ctx, 'elsewhere', { address: bad })).toThrow('type the whole address');
    expect(openDoor(ctx, 'elsewhere', { address: 'SAM.Example.com/x' })).toMatchObject({
      open: true,
      address: 'https://sam.example.com',
    });
    expect(closeDoor(ctx, 'elsewhere')).toMatchObject({
      open: false,
      address: 'https://sam.example.com',
    });
    expect(
      listAudit(ctx)
        .items.slice(0, 2)
        .map((a) => a.summary),
    ).toEqual([
      'Stopped letting in other computers from elsewhere',
      'Let in other computers from elsewhere at https://sam.example.com',
    ]);
  });

  it('do not open another computer that the data was copied to', () => {
    const { ctx } = setup();
    openDoor(ctx, 'network', { card: 'en0' });
    expect(getDoor(ctx, 'network').open).toBe(true);
    ctx.db
      .prepare("UPDATE outside_doors SET settings = json_set(settings, '$.computer', 'other')")
      .run();
    expect(getDoor(ctx, 'network').open).toBe(false);
  });

  it('let a request in only by the door it fits', () => {
    const { ctx } = setup();
    const at = (host: string, more = {}) => ({
      overNetwork: false,
      host,
      forwardedProto: undefined,
      forwarded: false,
      ...more,
    });
    const far = { forwardedProto: 'https', forwarded: true };
    // Closed: exactly as before.
    expect(doorOf(ctx, at('127.0.0.1:4100', { forwarded: true }), true, [])).toBe('here');
    expect(doorOf(ctx, at('sam.example.com', far), false, [])).toBeNull();
    openDoor(ctx, 'elsewhere', { address: 'https://sam.example.com' });
    expect(doorOf(ctx, at('sam.example.com', far), false, [])).toBe('elsewhere');
    expect(doorOf(ctx, at('sam.example.com'), false, [])).toBeNull();
    expect(doorOf(ctx, at('evil.example.com', far), false, [])).toBeNull();
    expect(doorOf(ctx, at('127.0.0.1:4100'), true, [])).toBe('here');
    expect(doorOf(ctx, at('127.0.0.1:4100', far), true, [])).toBeNull();
    const lan = { overNetwork: true };
    expect(doorOf(ctx, at('mac.local:4143', lan), false, ['mac.local:4143'])).toBeNull();
    openDoor(ctx, 'network', { card: 'en0' });
    expect(doorOf(ctx, at('Mac.local:4143', lan), false, ['mac.local:4143'])).toBe('network');
    expect(doorOf(ctx, at('127.0.0.1:4143', lan), true, ['mac.local:4143'])).toBeNull();
  });

  it('are all shut after a backup is put back', async () => {
    const { ctx, owner } = setup();
    openDoor(ctx, 'phones');
    const phone = await pairPhone(ctx, owner);
    shutAfterRestore(ctx.db, ctx.now().toISOString());
    expect(listDoors(ctx).some((d) => d.open)).toBe(false);
    expect(listPhones(ctx, owner)[0]).toMatchObject({ cutOffWhy: 'A backup was put back' });
    expect(() => phone.send('home')).toThrow('not connected');
  });
});

describe('signing in from another computer', () => {
  const from = { door: 'elsewhere' as const, address: '203.0.113.5', browser: 'Firefox' };
  it('needs two-step sign-in, and the session works through that door only', () => {
    const { ctx, owner, ben } = setup();
    openDoor(ctx, 'elsewhere', { address: 'https://sam.example.com' });
    const input = { email: 'a@b.example', password: PASSWORD };
    // The same words whether or not the password was right.
    expect(() => loginFromOutside(ctx, from, input)).toThrow('That did not work');
    expect(() => loginFromOutside(ctx, from, { ...input, password: 'no no no no' })).toThrow(
      'That did not work',
    );
    const secret = twoStep(ctx, owner);
    expect(() => loginFromOutside(ctx, from, input)).toThrow('6-digit code');
    const s = loginFromOutside(ctx, from, { ...input, code: code(secret, ctx) });
    expect(authenticateAt(ctx, s.token, 'elsewhere').id).toBe(owner.id);
    expect(() => authenticateAt(ctx, s.token, 'here')).toThrow('sign in again');
    expect(() => authenticateAt(ctx, s.token, 'network')).toThrow('sign in again');
    expect(listOutsideSessions(ctx, owner)).toMatchObject([
      { userName: 'Ann', address: '203.0.113.5', browser: 'Firefox', door: 'elsewhere' },
    ]);
    expect(listOutsideSessions(ctx, ben)).toEqual([]);
    expect(() => {
      endOutsideSession(ctx, ben, listOutsideSessions(ctx, owner)[0]?.id ?? '');
    }).toThrow('not found');
    // Used now and then it lasts; half a day unused ends it.
    ctx.advance(11 * 3_600_000);
    authenticateAt(ctx, s.token, 'elsewhere');
    ctx.advance(11 * 3_600_000);
    authenticateAt(ctx, s.token, 'elsewhere');
    ctx.advance(13 * 3_600_000);
    expect(() => authenticateAt(ctx, s.token, 'elsewhere')).toThrow('sign in again');
  });

  it('ends at once when it is stopped, the door closes or the person leaves', () => {
    const { ctx, owner, ben } = setup();
    openDoor(ctx, 'elsewhere', { address: 'https://sam.example.com' });
    const secret = twoStep(ctx, ben);
    const enter = () => {
      ctx.advance(60_000);
      return loginFromOutside(ctx, from, {
        email: 'ben@b.example',
        password: PASSWORD,
        code: code(secret, ctx),
      }).token;
    };
    const one = enter();
    endOutsideSession(ctx, owner, listOutsideSessions(ctx, owner)[0]?.id ?? '');
    expect(() => authenticateAt(ctx, one, 'elsewhere')).toThrow('sign in again');
    const two = enter();
    closeDoor(ctx, 'elsewhere');
    openDoor(ctx, 'elsewhere', { address: 'https://sam.example.com' });
    expect(() => authenticateAt(ctx, two, 'elsewhere')).toThrow('sign in again');
    const three = enter();
    setUserDisabled(ctx, ben.id, true);
    expect(() => authenticateAt(ctx, three, 'elsewhere')).toThrow('sign in again');
  });

  it('allows few tries, and a stranger can not lock the person out', () => {
    const { ctx, owner } = setup();
    openDoor(ctx, 'elsewhere', { address: 'https://sam.example.com' });
    const secret = twoStep(ctx, owner);
    const wrong = () =>
      loginFromOutside(ctx, from, { email: 'a@b.example', password: PASSWORD, code: '000000' });
    for (let i = 0; i < 5; i++) expect(wrong).toThrow('That code is not right');
    expect(wrong).toThrow('Too many tries');
    const other = { ...from, address: '198.51.100.7' };
    const s = loginFromOutside(ctx, other, {
      email: 'a@b.example',
      password: PASSWORD,
      code: code(secret, ctx),
    });
    expect(s.user.id).toBe(owner.id);
  });
});

describe('the certificate for the network', () => {
  it('is a real one for these names only, and no authority', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    const c = selfSignedCertificate(['mac.local', '192.168.1.20'], now);
    const x = new X509Certificate(c.cert);
    expect(x.verify(x.publicKey)).toBe(true);
    expect(x.checkPrivateKey(createPrivateKey(c.key))).toBe(true);
    expect(x.ca).toBe(false);
    expect(x.checkHost('mac.local')).toBe('mac.local');
    expect(x.checkHost('bank.example')).toBeUndefined();
    expect(x.checkIP('192.168.1.20')).toBe('192.168.1.20');
    expect(x.validTo).toBe('Feb 10 00:00:00 2029 GMT');
    expect(certificateFingerprint(c.cert).replaceAll(' ', '')).toBe(
      x.fingerprint256.replaceAll(':', ''),
    );
  });
  it('stays the same until the name changes or it nearly ends', () => {
    const { ctx } = setup();
    const one = networkCertificate(ctx, 'mac.local', '192.168.1.20');
    expect(networkCertificate(ctx, 'mac.local', '192.168.1.99')).toEqual(one);
    const two = networkCertificate(ctx, 'new.local', '192.168.1.99');
    expect(two).not.toEqual(one);
    ctx.advance(795 * 86_400_000);
    expect(networkCertificate(ctx, 'new.local', '192.168.1.99')).not.toEqual(two);
  });
});

describe('a paired phone', () => {
  it('pairs once with a code, and chooses a PIN', async () => {
    const { ctx, owner } = setup();
    await expect(pairPhone(ctx, owner)).rejects.toThrow('not switched phones on');
    openDoor(ctx, 'phones');
    const phone = await pairPhone(ctx, owner, { pin: null });
    expect(phone.code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(() => phone.pairAgain()).toThrow('does not work any more');
    expect(phone.state()).toBe('paired');
    expect(phone.send('home')).toMatchObject({ hasPin: false, unlocked: false });
    for (const [pin, why] of [
      ['1234', '6 to 12 digits'],
      ['111111', 'easy to guess'],
      ['234567', 'easy to guess'],
    ] as const)
      expect(() => {
        phone.choosePin(pin);
      }).toThrow(why);
    phone.choosePin('480913');
    expect(() => {
      phone.choosePin('480914');
    }).toThrow('already has a PIN');
    expect(phone.send('home')).toMatchObject({ hasPin: true, unlocked: true });
  });

  it('needs a code that is not old, and not one of somebody who left', async () => {
    const { ctx, ben } = setup();
    openDoor(ctx, 'phones');
    await expect(pairPhone(ctx, ben, { wait: 10 * 60_000 })).rejects.toThrow('does not work');
    await expect(
      pairPhone(ctx, ben, {
        before: () => {
          setUserDisabled(ctx, ben.id, true);
        },
      }),
    ).rejects.toThrow('not found');
  });

  it('refuses what was changed, repeated or sealed for something else', async () => {
    const { ctx, owner } = setup();
    openDoor(ctx, 'phones');
    const phone = await pairPhone(ctx, owner);
    const box = phone.seal({ n: 50, op: 'home', args: {} });
    expect(phone.open(box).op).toBe('home');
    expect(() => phone.open(box)).toThrow('already used');
    expect(() => phone.open(phone.seal({ n: 49, op: 'home', args: {} }))).toThrow('already used');
    const bytes = Buffer.from(phone.seal({ n: 60, op: 'home', args: {} }), 'base64url');
    bytes[20] = (bytes[20] ?? 0) ^ 1;
    expect(() => phone.open(bytes.toString('base64url'))).toThrow('not from a paired phone');
    // An answer sent back as if it were a message.
    expect(() =>
      phone.open(phone.open(phone.seal({ n: 70, op: 'x', args: {} })).answer({})),
    ).toThrow('not from a paired phone');
  });

  it('locks after ten minutes, and the fifth wrong PIN cuts it off', async () => {
    const { ctx, owner } = setup();
    openDoor(ctx, 'phones');
    const phone = await pairPhone(ctx, owner);
    ctx.advance(9 * 60_000);
    expect(phone.send('home').unlocked).toBe(true);
    ctx.advance(9 * 60_000);
    expect(phone.send('home').unlocked).toBe(true);
    ctx.advance(10 * 60_000);
    expect(phone.send('home').unlocked).toBe(false);
    expect(phone.unlock('000000')).toEqual({ ok: false, left: 4 });
    expect(phone.unlock('480913')).toEqual({ ok: true, left: 5 });
    for (const left of [4, 3, 2, 1, 0]) expect(phone.unlock('000000')).toEqual({ ok: false, left });
    expect(() => phone.send('home')).toThrow('not connected');
    expect(listPhones(ctx, owner)[0]?.cutOffWhy).toBe('The wrong PIN was typed five times');
  });

  it('is cut off by its person or the owner, and when the person leaves', async () => {
    const { ctx, owner, ben } = setup();
    openDoor(ctx, 'phones');
    const his = await pairPhone(ctx, ben);
    const hers = await pairPhone(ctx, owner);
    expect(listPhones(ctx, ben)).toHaveLength(1);
    expect(listPhones(ctx, owner)).toHaveLength(2);
    expect(() => {
      cutOffPhone(ctx, ben, hers.id);
    }).toThrow('not found');
    cutOffPhone(ctx, owner, his.id);
    cutOffPhone(ctx, owner, his.id);
    expect(() => his.send('home')).toThrow('not connected');
    expect(
      ctx.db
        .prepare('SELECT count(*) FROM workspace_meta WHERE key = ?')
        .pluck()
        .get(`phone:${his.id}`),
    ).toBe(0);
    const next = await pairPhone(ctx, ben);
    setUserDisabled(ctx, ben.id, true);
    expect(() => next.send('home')).toThrow('not connected');
    cutOffLeavers(ctx);
    expect(listPhones(ctx, owner).find((p) => p.id === next.id)?.cutOffAt).not.toBeNull();
  });
});

describe('a notification', () => {
  it('is encrypted as the standard’s own example (RFC 8291, section 5)', () => {
    const point = Buffer.from(
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
      'base64url',
    );
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    };
    const d = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
    const sealed = encryptPush(
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      'When I grow up, I want to be a watermelon',
      {
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
        keys: {
          publicKey: createPublicKey({ key: jwk, format: 'jwk' }),
          privateKey: createPrivateKey({ key: { ...jwk, d }, format: 'jwk' }),
        },
      },
    );
    expect(sealed.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });
});

describe('an online AI app', () => {
  const resource = 'https://relay.example/s/abc/ai/mcp';
  const verifier = 'v'.repeat(50);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const back = 'https://claude.example/callback';

  function connect(ctx: Ctx, user: User, o: { changes?: boolean; allow?: boolean } = {}) {
    const client = registerAiClient(ctx, { client_name: 'Claude', redirect_uris: [back] });
    const asked = askToConnect(ctx, client, {
      redirectUri: back,
      challenge,
      state: 's1',
      resource,
      scope: 'sam.read',
    });
    answerAiRequest(ctx, user, asked.shown.toLowerCase().replace('-', ' '), {
      allow: o.allow ?? true,
      changes: o.changes ?? false,
    });
    const answer = connectAnswer(ctx, asked.id, 'https://relay.example/s/abc/ai');
    const to = new URL(answer.state === 'go' ? answer.to : 'https://nowhere.example');
    const swap = (more = {}) =>
      keysForCode(ctx, {
        code: to.searchParams.get('code') ?? '',
        verifier,
        clientId: client.id,
        redirectUri: back,
        resource,
        ...more,
      });
    return { client, asked, to, swap };
  }

  it('is let in by the code its page shows, for reading only', () => {
    const { ctx, owner, ben } = setup();
    expect(() => lookAtAiRequest(ctx, 'AAAA-AAAA')).toThrow('not switched');
    openDoor(ctx, 'ai');
    expect(() => lookAtAiRequest(ctx, 'AAAA-AAAA')).toThrow('No app is waiting');
    const c = connect(ctx, ben, { changes: true });
    expect(c.to.origin + c.to.pathname).toBe(back);
    expect(c.to.searchParams.get('state')).toBe('s1');
    expect(c.to.searchParams.get('iss')).toBe('https://relay.example/s/abc/ai');
    expect(connectAnswer(ctx, c.asked.id, 'x')).toEqual({ state: 'over' });
    const keys = c.swap();
    expect(keys.scope).toBe('sam.read'); // Changes were ticked, but the owner has not allowed them.
    expect(letInAi(ctx, keys.access_token, resource)).toMatchObject({
      name: 'Claude',
      changes: false,
      user: { id: ben.id },
    });
    expect(() => letInAi(ctx, keys.access_token, 'https://other.example')).toThrow('Connect');
    expect(() => letInAi(ctx, undefined, resource)).toThrow('Connect');
    expect(() => c.swap()).toThrow('has ended'); // The code works once.
    expect(listOutsideAiApps(ctx, owner)).toHaveLength(1);
    closeDoor(ctx, 'ai');
    expect(() => letInAi(ctx, keys.access_token, resource)).toThrow('Connect');
  });

  it('gets nothing with a stolen code, a wrong address or after a no', () => {
    const { ctx, owner, ben } = setup();
    openDoor(ctx, 'ai', { changes: true });
    for (const more of [
      { verifier: 'w'.repeat(50) },
      { verifier: 'short' },
      { clientId: 'someone else' },
      { redirectUri: 'https://evil.example' },
      { resource: 'https://other.example' },
    ])
      expect(() => connect(ctx, owner).swap(more)).toThrow('has ended');
    const late = connect(ctx, owner);
    ctx.advance(61_000);
    expect(() => late.swap()).toThrow('has ended');
    const left = connect(ctx, ben);
    setUserDisabled(ctx, ben.id, true);
    expect(() => left.swap()).toThrow('has ended');
    const no = connect(ctx, owner, { allow: false });
    expect(no.to.searchParams.get('error')).toBe('access_denied');
    expect(no.to.searchParams.has('code')).toBe(false);
  });

  it('renews its keys, and an old key used again cuts it off', () => {
    const { ctx, owner, ben } = setup();
    openDoor(ctx, 'ai', { changes: true });
    const c = connect(ctx, ben, { changes: true });
    const one = c.swap();
    expect(one.scope).toBe('sam.read sam.ask_for_changes');
    ctx.advance(3_600_000);
    expect(() => letInAi(ctx, one.access_token, resource)).toThrow('Connect');
    const two = renewKeys(ctx, one.refresh_token, c.client.id);
    expect(letInAi(ctx, two.access_token, resource).changes).toBe(true);
    openDoor(ctx, 'ai', { changes: false });
    expect(letInAi(ctx, two.access_token, resource).changes).toBe(false);
    expect(() => renewKeys(ctx, 'samor_x', c.client.id)).toThrow('has ended');
    expect(() => renewKeys(ctx, one.refresh_token, c.client.id)).toThrow('has ended');
    expect(() => letInAi(ctx, two.access_token, resource)).toThrow('Connect');
    expect(() => {
      cutOffAiApp(ctx, ben, 'nope');
    }).toThrow('not found');
    const again = connect(ctx, ben).swap();
    cutOffAiApp(ctx, owner, listOutsideAiApps(ctx, ben)[0]?.id ?? '');
    expect(() => letInAi(ctx, again.access_token, resource)).toThrow('Connect');
  });

  it('can only return where it said it would', () => {
    const { ctx } = setup();
    const uris = (redirect_uris: string[]) => () => registerAiClient(ctx, { redirect_uris });
    for (const bad of [
      'http://claude.example/x',
      'javascript:alert(1)',
      'https://a.example/#x',
      'x',
    ])
      expect(uris([bad])).toThrow('https addresses');
    expect(uris([])).toThrow();
    const app = registerAiClient(ctx, { redirect_uris: [back, 'http://127.0.0.1/cb'] });
    expect(app.name).toBe('An AI app');
    expect(knownAiClient(ctx, app.id)).toEqual(app);
    expect(knownAiClient(ctx, `${app.id.slice(0, -1)}z`)).toBeNull();
    expect(knownAiClient(makeCtx(), app.id)).toBeNull();
    expect(redirectFits(app, back)).toBe(true);
    expect(redirectFits(app, `${back}/more`)).toBe(false);
    expect(redirectFits(app, 'http://127.0.0.1:7777/cb')).toBe(true);
    expect(redirectFits(app, 'http://127.0.0.1:7777/other')).toBe(false);
    expect(redirectFits(app, 'nonsense')).toBe(false);
    const id = 'https://chat.example/app.json';
    expect(
      aiClientFromDocument(id, { client_id: id, client_name: 'Chat', redirect_uris: [back] }).name,
    ).toBe('Chat');
    expect(() =>
      aiClientFromDocument(id, { client_id: 'https://x.example', redirect_uris: [back] }),
    ).toThrow('another app');
  });

  it('can not pile up requests', () => {
    const { ctx } = setup();
    const client = registerAiClient(ctx, { redirect_uris: [back] });
    const ask = () =>
      askToConnect(ctx, client, { redirectUri: back, challenge, state: null, resource, scope: '' });
    for (let i = 0; i < 50; i++) ask();
    expect(ask).toThrow('Too many apps');
    ctx.advance(10 * 60_000);
    const a = ask();
    expect(connectAnswer(ctx, a.id, 'x')).toMatchObject({ state: 'waiting', shown: a.shown });
  });
});

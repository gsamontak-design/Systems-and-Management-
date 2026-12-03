import { describe, expect, it } from 'vitest';
import {
  authenticateApiKey,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from '../src/security/apiKeys.js';
import {
  createInboundWebhook,
  getInboundWebhook,
  listInboundWebhooks,
  setInboundWebhookDisabled,
  signWebhookBody,
  verifyInboundWebhook,
} from '../src/security/inboundWebhooks.js';
import { safeEqual, workspaceSecret } from '../src/security/secrets.js';
import { signTrackingToken, verifyTrackingToken } from '../src/security/tracking.js';
import { makeCtx } from './helpers.js';

describe('API keys', () => {
  it('creates a key shown once, stores only its hash, and authenticates it', () => {
    const ctx = makeCtx();
    const { key, apiKey } = createApiKey(ctx, { name: 'Website' });
    expect(key).toMatch(/^sam_[A-Za-z0-9_-]{32}$/);
    expect(apiKey.prefix).toBe(key.slice(0, 10));
    const stored = JSON.stringify(ctx.db.prepare('SELECT * FROM api_keys').all());
    expect(stored).not.toContain(key);
    ctx.advance(1000);
    expect(authenticateApiKey(ctx, key)).toMatchObject({
      id: apiKey.id,
      lastUsedAt: '2026-12-03T00:00:01.000Z',
    });
    expect(listApiKeys(ctx)[0]?.lastUsedAt).toBe('2026-12-03T00:00:01.000Z');
  });

  it('rejects missing, wrong, malformed and revoked keys', () => {
    const ctx = makeCtx();
    const { key, apiKey } = createApiKey(ctx, { name: 'x' });
    for (const bad of [undefined, '', 'nope', 'sam_wrong', `${key}x`]) {
      expect(() => authenticateApiKey(ctx, bad)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED' }),
      );
    }
    expect(revokeApiKey(ctx, apiKey.id).revokedAt).not.toBeNull();
    expect(revokeApiKey(ctx, apiKey.id).revokedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(() => authenticateApiKey(ctx, key)).toThrow(
      expect.objectContaining({ code: 'UNAUTHORIZED' }),
    );
    expect(() => revokeApiKey(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => createApiKey(ctx, { name: ' ' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });
});

describe('tracking tokens', () => {
  it('round-trips open and click payloads', () => {
    const ctx = makeCtx();
    const open = { kind: 'open', contactId: 'c1', messageId: 'm1' } as const;
    const click = {
      kind: 'click',
      contactId: 'c1',
      messageId: 'm1',
      url: 'https://acme.io/p?a=1',
    } as const;
    expect(verifyTrackingToken(ctx, signTrackingToken(ctx, open))).toEqual(open);
    expect(verifyTrackingToken(ctx, signTrackingToken(ctx, click))).toEqual(click);
  });

  it('rejects tampered, foreign, malformed and unsafe tokens', () => {
    const ctx = makeCtx();
    const token = signTrackingToken(ctx, { kind: 'open', contactId: 'c1', messageId: 'm1' });
    const [body, sig] = token.split('.') as [string, string];
    const forgedBody = Buffer.from(
      JSON.stringify({ kind: 'open', contactId: 'c2', messageId: 'm1' }),
    ).toString('base64url');
    expect(verifyTrackingToken(ctx, `${forgedBody}.${sig}`)).toBeNull();
    // Change the last character to a different one (the secret is random, so it may be "0").
    const flipped = sig.endsWith('0') ? '1' : '0';
    expect(verifyTrackingToken(ctx, `${body}.${sig.slice(0, -1)}${flipped}`)).toBeNull();
    expect(verifyTrackingToken(makeCtx(), token)).toBeNull();
    expect(verifyTrackingToken(ctx, 'garbage')).toBeNull();
    expect(verifyTrackingToken(ctx, '.abc')).toBeNull();
    expect(verifyTrackingToken(ctx, 'x'.repeat(5000))).toBeNull();
    expect(() =>
      signTrackingToken(ctx, {
        kind: 'click',
        contactId: 'c',
        messageId: 'm',
        url: 'javascript:alert(1)',
      }),
    ).toThrow();
  });

  it('rejects a correctly signed body that is not a valid payload', async () => {
    const ctx = makeCtx();
    const { hmacSha256 } = await import('../src/security/secrets.js');
    const secret = workspaceSecret(ctx, 'tracking_secret');
    for (const raw of ['not json', JSON.stringify({ kind: 'open' })]) {
      const body = Buffer.from(raw).toString('base64url');
      expect(verifyTrackingToken(ctx, `${body}.${hmacSha256(secret, body)}`)).toBeNull();
    }
  });

  it('keeps one secret per workspace', () => {
    const ctx = makeCtx();
    expect(workspaceSecret(ctx, 'a')).toBe(workspaceSecret(ctx, 'a'));
    expect(workspaceSecret(ctx, 'a')).not.toBe(workspaceSecret(ctx, 'b'));
  });

  it('compares strings safely', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('inbound webhooks', () => {
  it('verifies signed bodies and refuses everything else', () => {
    const ctx = makeCtx();
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    expect(getInboundWebhook(ctx, hook.id)).toEqual(hook);
    expect(listInboundWebhooks(ctx)).toEqual([hook]);
    const body = '{"email":"a@b.co"}';
    expect(verifyInboundWebhook(ctx, hook.id, body, signWebhookBody(hook.secret, body)).id).toBe(
      hook.id,
    );
    const fails = [
      () => verifyInboundWebhook(ctx, hook.id, body, undefined),
      () => verifyInboundWebhook(ctx, hook.id, body, signWebhookBody('wrong', body)),
      () => verifyInboundWebhook(ctx, hook.id, `${body} `, signWebhookBody(hook.secret, body)),
      () => verifyInboundWebhook(ctx, 'missing', body, signWebhookBody(hook.secret, body)),
    ];
    for (const f of fails) expect(f).toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }));
    setInboundWebhookDisabled(ctx, hook.id, true);
    expect(() =>
      verifyInboundWebhook(ctx, hook.id, body, signWebhookBody(hook.secret, body)),
    ).toThrow(expect.objectContaining({ code: 'UNAUTHORIZED' }));
    expect(setInboundWebhookDisabled(ctx, hook.id, false).disabledAt).toBeNull();
  });

  it('validates new webhooks', () => {
    const ctx = makeCtx();
    expect(() => createInboundWebhook(ctx, { name: 'x', eventType: 'Order Placed' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => getInboundWebhook(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => setInboundWebhookDisabled(ctx, 'missing', true)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});

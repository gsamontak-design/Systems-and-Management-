import { describe, expect, it } from 'vitest';
import { connectShop, listShops, saveSettings, setBasketEmail } from '@sam/core';
import { createBackground } from '../src/connections.js';
import { NOT_IN_PRACTICE } from '../src/practice.js';
import { order, person, shopify, usd } from '../../core/test/fakeShopify.js';
import { makeCtx } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

const keys = { address: 'bloom', clientId: 'abc', secret: 'secret-secret' };

describe('online shops', () => {
  it('connects a shop, brings its orders in and lets go of it', async () => {
    const s = shopify({ orders: [order('1001')], customers: [person('ann@shop.example')] });
    const { ctx, ok, call, base } = await owner({ fetch: s.deps.fetch });
    const shop = await ok<{ id: string }>('connectShop', { kind: 'shopify', keys });
    expect(await ok('syncShop', { id: shop.id })).toMatchObject({ orders: 1 });
    expect(await ok('shops')).toMatchObject([{ name: 'Bloom', baskets: { open: 0 } }]);
    // The keys never go back to a screen.
    expect(JSON.stringify(await ok('shops'))).not.toContain('secret-secret');
    const [o] = await ok<{ contactId: string }[]>('shopOrders');
    expect(await ok('shopOrders', { contactId: o?.contactId })).toHaveLength(1);
    expect(
      await ok('setBasketEmail', { id: shop.id, email: { on: true, hours: 4 } }),
    ).toMatchObject({ templateId: expect.any(String) as string });
    expect((await call('addEtsyFile', { csv: 'a,b' })).status).toBe(400);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('shops')).toBe(200);
    for (const op of [
      'connectShop',
      'syncShop',
      'disconnectShop',
      'setBasketEmail',
      'addEtsyFile',
    ]) {
      expect(await staff(op, { id: shop.id, kind: 'shopify', keys })).toBe(403);
    }
    expect(await ok('disconnectShop', { id: shop.id })).toMatchObject({ connected: false });
  });

  it('is looked at in the background, and emails about a basket only with a mailbox', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      defaultCurrency: 'USD',
      postalAddress: '1 Main St, Town',
    });
    const at = new Date(ctx.now().getTime() - 5 * 3_600_000).toISOString();
    const s = shopify({
      abandonedCheckouts: [
        {
          id: 'b1',
          createdAt: at,
          completedAt: null,
          abandonedCheckoutUrl: 'https://bloom.myshopify.com/checkouts/b1',
          totalPriceSet: usd('30.00'),
          customer: person('ann@shop.example', 'SUBSCRIBED'),
          lineItems: { nodes: [{ title: 'Tulips', quantity: 3 }] },
        },
      ],
    });
    const sent: string[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        fetch: s.deps.fetch,
        makeSmtp: () => ({
          send: (m) => {
            sent.push(m.to);
            return Promise.resolve({ providerMessageId: 'p' });
          },
          verify: () => Promise.resolve(),
          close: () => undefined,
        }),
      },
    });
    const on = () => bg.connections.status(ctx).jobs.find((j) => j.name === 'shops')?.active;
    expect(on()).toBe(false);
    const { id } = await connectShop(ctx, 'shopify', keys, s.deps);
    ctx.db.prepare("UPDATE shops SET created_at = '2026-01-01T00:00:00.000Z'").run();
    setBasketEmail(ctx, id, { on: true, hours: 4 });
    expect(on()).toBe(true);
    await bg.runJob('shops');
    expect(listShops(ctx)).toMatchObject([{ complete: true }]);
    expect(sent).toEqual([]);
    await bg.connections.saveMailbox(ctx, {
      preset: 'gmail',
      user: 'hello@bloom.example',
      password: 'app-password',
    });
    await bg.runJob('shops');
    await bg.runJob('shops');
    expect(sent).toEqual([expect.stringContaining('ann@shop.example')]);
    s.say(() => Promise.reject(new Error('off')));
    await bg.runJob('shops');
    expect(bg.connections.status(ctx).jobs.find((j) => j.name === 'shops')?.lastError).toMatch(
      /Bloom: Shopify could not be reached/,
    );
  });

  it('is not for practice copies', () => {
    for (const op of ['connectShop', 'syncShop', 'disconnectShop']) {
      expect(NOT_IN_PRACTICE.has(op)).toBe(true);
    }
  });
});

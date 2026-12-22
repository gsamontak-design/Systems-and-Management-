import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  builtInActions,
  createInboundWebhook,
  createWorkflow,
  saveSettings,
  setWorkflowStatus,
  signWebhookBody,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';
import { connectRelay } from './batch5Relay.kit.js';

let h: Harness;
let relay: Server;
let base = '';
let known: string[] = [];

beforeAll(async () => {
  const gone = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));
  h = await startHarness({
    deps: {
      // The business's own name leads to the relay, as it would at Cloudflare.
      fetch: (url, init) =>
        fetch(
          typeof url === 'string' || url instanceof URL
            ? String(url).replace('https://go.bloom.example', new URL(base).origin)
            : url,
          init,
        ),
      dns: {
        resolveTxt: gone,
        resolveMx: gone,
        resolve4: () => (known.length === 0 ? gone() : Promise.resolve(known)),
        resolve6: gone,
      },
    },
  });
  saveSettings(h.app.ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market Street',
  });
  ({ base, relay } = await connectRelay(h.app.ctx));
}, 120_000);
afterAll(async () => {
  relay.closeAllConnections();
  relay.close();
  await h.close();
});

it('puts the business’s own web address in links, and takes it back', async () => {
  const { page, go, see, shot } = h;
  await go('settings', 'Settings');
  await page.getByText('Use your own web address in links').click();
  await page.getByLabel('Your own address').fill('go.bloom.example');
  await page.getByRole('button', { name: 'Check address' }).click();
  await see(/not in the internet’s address book yet/);
  known = ['93.184.216.34'];
  await page.getByRole('button', { name: 'Check address' }).click();
  await see(/leads to your online relay/);
  await shot('own-address');
  await page.getByRole('button', { name: 'Use it in links' }).click();
  // It stays unfolded where the owner was working.
  await see('Your own web address: go.bloom.example');
  expect(await page.getByLabel('Your public address').inputValue()).toBe(
    base.replace(new URL(base).origin, 'https://go.bloom.example'),
  );
  await page.setViewportSize({ width: 390, height: 800 });
  await shot('own-address-phone');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'Go back to the relay’s address' }).click();
  await see('Use your own web address in links');
  expect(h.errors).toEqual([]);
});

it('lets an automation answer a webhook that comes through the relay', async () => {
  const { app, page, go, see, shot } = h;
  const { ctx } = app;
  const registry = builtInActions();
  const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
  const wf = createWorkflow(ctx, registry, {
    name: 'Answer the shop',
    definition: {
      trigger: { type: 'event', eventType: 'shop.order_placed' },
      entry: 'r',
      nodes: [
        {
          id: 'r',
          type: 'action',
          action: 'reply_to_webhook',
          params: { body: '{"thanks": "{{email}}"}' },
          next: null,
        },
      ],
    },
  });
  setWorkflowStatus(ctx, registry, wf.id, 'active');
  // Somebody else each time: a person goes through an automation once.
  let who = 0;
  const post = async () => {
    who += 1;
    const body = JSON.stringify({ email: `p${String(who)}@x.example` });
    const res = await fetch(`${base}/hooks/${hook.id}`, {
      method: 'POST',
      headers: { 'x-sam-signature': signWebhookBody(hook.secret, Buffer.from(body)) },
      body,
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  await go('hooks', 'Webhooks');
  await see('Replies through the website relay');
  expect((await post()).status).toBe(202);
  await page.getByRole('button', { name: 'Switch replies on' }).click();
  await page.getByRole('button', { name: 'Switch replies off' }).waitFor();
  await shot('hook-replies');
  await app.background.runJob('relay');
  let answer = await post();
  // The relay job starts the question; the first posts may still come before it is open.
  for (let i = 0; i < 50 && answer.status === 202; i++) {
    await new Promise((r) => setTimeout(r, 50));
    answer = await post();
  }
  expect(answer).toEqual({ status: 200, body: { thanks: `p${String(who)}@x.example` } });
  await page.setViewportSize({ width: 390, height: 800 });
  await shot('hook-replies-phone');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'Switch replies off' }).click();
  await page.getByRole('button', { name: 'Switch replies on' }).waitFor();
  expect(h.errors).toEqual([]);
});

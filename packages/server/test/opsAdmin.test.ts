import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  builtInActions,
  drain,
  getRelayConnection,
  initWorkspace,
  listAudit,
  saveRelayConnection,
} from '@sam/core';
import { owner, teammate } from './kit.js';
import { tempDir } from '../../core/test/helpers.js';

describe('app API: admin area', () => {
  it('apps: connect Slack, send a test, disconnect', async () => {
    const posts: string[] = [];
    let failNext = false;
    const { ok, call } = await owner({
      fetch: ((url: string | URL) => {
        posts.push(String(url));
        if (failNext) return Promise.reject(new Error('down'));
        return Promise.resolve(new Response('ok'));
      }) as typeof fetch,
    });
    const before = await ok<{ app: string; connected: boolean }[]>('apps');
    expect(before.find((a) => a.app === 'slack')?.connected).toBe(false);
    const hook = 'https://hooks.slack.com/services/T/B/X';
    const after = await ok<{ app: string; connected: boolean }[]>('saveApp', {
      app: 'slack',
      settings: { webhookUrl: hook },
    });
    expect(after.find((a) => a.app === 'slack')?.connected).toBe(true);
    expect(await ok('testApp', { app: 'slack' })).toEqual({ sent: true });
    expect(posts).toEqual([hook]);
    expect((await call('testApp', { app: 'notion' })).status).toBe(400);
    posts.length = 0;
    await ok('saveApp', {
      app: 'discord',
      settings: { webhookUrl: 'https://discord.com/api/webhooks/1/x' },
    });
    failNext = true;
    const failed = await call('testApp', { app: 'discord' });
    expect(failed.body.error?.message).toContain("The test didn't arrive: down");
    const gone = await ok<{ app: string; connected: boolean }[]>('removeApp', { app: 'slack' });
    expect(gone.find((a) => a.app === 'slack')?.connected).toBe(false);
  });

  it('owners: list the team, own a contact, share out new leads', async () => {
    const { ok, ids } = await owner();
    const team = await ok<{ members: { id: string; name: string }[]; meId: string }>('teamMembers');
    expect(team.members.map((m) => m.name)).toEqual(['Sam']);
    expect(team.meId).toBe(team.members[0]?.id);
    const ann = await ok<{ ownerId: string | null }>('updateContact', {
      id: ids.ann,
      patch: { ownerId: team.meId },
    });
    expect(ann.ownerId).toBe(team.meId);
    const mine = await ok<{ items: { id: string }[] }>('contacts', { ownerId: team.meId });
    expect(mine.items.map((c) => c.id)).toEqual([ids.ann]);
    expect(await ok('leadRotation')).toEqual({ userIds: [], next: 0 });
    expect(await ok('saveLeadRotation', { userIds: [team.meId] })).toEqual({
      userIds: [team.meId],
      next: 0,
    });
  });

  it('API keys: make one, it works once shown, stop it', async () => {
    const { ok } = await owner();
    const made = await ok<{ key: string; apiKey: { id: string } }>('createApiKey', {
      name: 'Website',
    });
    expect(made.key).toMatch(/^sam_/);
    expect(await ok('apiKeys')).toEqual([
      expect.objectContaining({ id: made.apiKey.id, revokedAt: null }),
    ]);
    const stopped = await ok<{ revokedAt: string | null }>('revokeApiKey', {
      id: made.apiKey.id,
    });
    expect(stopped.revokedAt).not.toBeNull();
  });

  it('webhooks: make, list with the relay address, turn off and on', async () => {
    const { ok, call, ctx } = await owner();
    const hook = await ok<{ id: string; secret: string }>('createInboundWebhook', {
      hook: { name: 'Shop', eventType: 'shop.order_placed' },
    });
    expect(hook.secret.length).toBeGreaterThan(20);
    expect(await ok('inboundWebhooks')).toEqual({
      hooks: [expect.objectContaining({ id: hook.id })],
      relayAddress: null,
      relayReplies: false,
    });
    saveRelayConnection(ctx, {
      url: 'https://relay.invalid',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    expect(await ok('inboundWebhooks')).toMatchObject({
      relayAddress: 'https://relay.invalid/s/site_abcdefghijklmnop',
      relayReplies: false,
    });
    const off = await ok<{ disabledAt: string | null }>('setInboundWebhookDisabled', {
      id: hook.id,
      disabled: true,
    });
    expect(off.disabledAt).not.toBeNull();
    expect(
      (await call('createInboundWebhook', { hook: { name: 'x', eventType: 'Bad Name' } })).status,
    ).toBe(400);
  });

  it('outgoing webhooks: make, test, see the log, change, turn off, delete (owner and admin)', async () => {
    const posts: { url: string; signature: string | null }[] = [];
    const { ok, call, ctx, base } = await owner({
      fetch: ((url: string | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        posts.push({ url: String(url), signature: headers['X-SAM-Signature'] ?? null });
        return Promise.resolve(new Response('ok'));
      }) as typeof fetch,
    });
    const hook = await ok<{ id: string; secret: string }>('createOutgoingWebhook', {
      hook: { name: 'Zap', url: 'https://203.0.113.9/hook', events: ['deal.won', 'contact.*'] },
    });
    expect(hook.secret).toMatch(/^whsec_/);
    expect(await ok('outgoingWebhooks')).toEqual([expect.objectContaining({ id: hook.id })]);
    expect(await ok('testOutgoingWebhook', { id: hook.id })).toMatchObject({ status: 'sent' });
    expect(posts).toEqual([
      { url: 'https://203.0.113.9/hook', signature: expect.stringMatching(/^sha256=/) as unknown },
    ]);
    expect(await ok('webhookDeliveries', { id: hook.id })).toEqual([
      expect.objectContaining({ eventType: 'webhook.test', status: 'sent', responseStatus: 200 }),
    ]);
    expect(
      await ok('updateOutgoingWebhook', { id: hook.id, hook: { events: ['deal.*'] } }),
    ).toMatchObject({ events: ['deal.*'] });
    expect(
      (
        await call('createOutgoingWebhook', {
          hook: { name: 'x', url: 'http://a.example', events: ['a.b'] },
        })
      ).status,
    ).toBe(400);
    expect(await ok('setOutgoingWebhookDisabled', { id: hook.id, disabled: true })).toMatchObject({
      disabledAt: expect.any(String) as unknown,
    });
    expect(listAudit(ctx, { action: 'app.createOutgoingWebhook' }).items).toHaveLength(1);
    const admin = await teammate(ctx, base, 'admin');
    expect(await admin('outgoingWebhooks')).toBe(200);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('outgoingWebhooks')).toBe(403);
    expect(await staff('createOutgoingWebhook', { hook: {} })).toBe(403);
    expect(await ok('deleteOutgoingWebhook', { id: hook.id })).toEqual({ deleted: true });
    expect((await call('webhookDeliveries', { id: hook.id })).status).toBe(404);
  });

  it('pipelines and starter scoring rules', async () => {
    const { ok, call } = await owner();
    const p = await ok<{ stages: unknown[] }>('createPipeline', {
      pipeline: {
        name: 'Weddings',
        stages: [
          { name: 'Enquiry' },
          { name: 'Booked', outcome: 'won' },
          { name: 'No', outcome: 'lost' },
        ],
      },
    });
    expect(p.stages).toHaveLength(3);
    const existing = await ok<{ id: string }[]>('scoreRules');
    for (const r of existing) await ok('deleteScoreRule', { id: r.id });
    expect((await ok<unknown[]>('addStarterScoreRules')).length).toBeGreaterThan(2);
    expect((await call('addStarterScoreRules')).status).toBe(409);
  });

  it('website relay: register with an admin token, or save an existing site', async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    let answer = new Response(
      JSON.stringify({ siteId: 'site_0123456789abcdef', pullKey: 'samr_x'.padEnd(40, 'y') }),
      { status: 201 },
    );
    const fetchImpl = ((url: string, init: RequestInit) => {
      seen.push({
        url,
        auth: new Headers(init.headers).get('authorization'),
        body: JSON.parse(init.body as string),
      });
      return Promise.resolve(answer);
    }) as typeof fetch;
    const { ok, call, ctx } = await owner({ fetch: fetchImpl });
    expect(await ok('relay')).toEqual({ connected: false });
    const token = 't'.repeat(40);
    const r = await ok('connectRelay', { url: 'https://relay.example/', adminToken: token });
    expect(r).toEqual({
      connected: true,
      url: 'https://relay.example',
      address: 'https://relay.example/s/site_0123456789abcdef',
    });
    expect(seen[0]).toMatchObject({
      url: 'https://relay.example/v1/sites',
      auth: `Bearer ${token}`,
    });
    expect(typeof (seen[0]?.body as { trackingKey?: unknown }).trackingKey).toBe('string');

    answer = new Response('{}', { status: 401 });
    const refused = await call('connectRelay', { url: 'https://relay.example', adminToken: token });
    expect(refused.body.error?.message).toBe('The relay did not accept that token');
    answer = new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 500 });
    expect(
      (await call('connectRelay', { url: 'https://relay.example', adminToken: token })).body.error
        ?.message,
    ).toBe('The relay said no: busy');
    answer = new Response('nope', { status: 502 });
    expect(
      (await call('connectRelay', { url: 'https://relay.example', adminToken: token })).body.error
        ?.message,
    ).toBe('The relay said no: status 502');

    await ok('connectRelay', {
      url: 'https://other.example',
      siteId: 'site_fedcba9876543210',
      pullKey: 'p'.repeat(32),
    });
    expect(getRelayConnection(ctx)?.siteId).toBe('site_fedcba9876543210');
    expect((await call('connectRelay', { url: 'ftp://x', adminToken: token })).status).toBe(400);
  });

  it('website relay: an unreachable relay is explained', async () => {
    const { call } = await owner({ fetch: () => Promise.reject(new Error('offline')) });
    const r = await call('connectRelay', {
      url: 'https://relay.example',
      adminToken: 't'.repeat(40),
    });
    expect(r.body.error?.message).toBe("Couldn't reach the relay at https://relay.example");
  });

  it('automation runs: see the steps and retry a failed one', async () => {
    let broken = true;
    const registry = builtInActions().register({
      name: 'flaky',
      label: 'Flaky',
      description: 'Fails until fixed',
      params: z.object({}).strict(),
      run: () => {
        if (broken) throw new Error('password wrong');
        return { ok: true };
      },
    });
    const { ok, call, ctx, ids } = await owner({ registry });
    const wf = await ok<{ id: string }>('createWorkflow', {
      name: 'Flaky one',
      definition: {
        trigger: { type: 'manual' },
        entry: 'flaky',
        nodes: [{ id: 'flaky', type: 'action', action: 'flaky', next: null }],
      },
    });
    await ok('setWorkflowStatus', { id: wf.id, status: 'active' });
    const run = await ok<{ id: string }>('enroll', { workflowId: wf.id, contactId: ids.ann });
    for (let i = 0; i < 3; i++) {
      await drain(ctx, registry);
      ctx.advance(11 * 60_000);
    }
    const loaded = await ok<{ enrollments: { id: string; status: string; contactName: string }[] }>(
      'workflow',
      { id: wf.id },
    );
    expect(loaded.enrollments[0]).toMatchObject({
      id: run.id,
      status: 'failed',
      contactName: 'Ann Lee',
    });
    const steps = await ok<{ steps: { outcome: string }[] }>('enrollment', { id: run.id });
    expect(steps.steps.map((s) => s.outcome)).toContain('failed');
    broken = false;
    expect(await ok('retryEnrollment', { id: run.id })).toMatchObject({ status: 'active' });
    expect((await call('retryEnrollment', { id: run.id })).status).toBe(409);
  });

  it('automation versions, restore, and the automation to start when one fails', async () => {
    const { ok, call, ctx, base } = await owner();
    const flow = (days: number) => ({
      trigger: { type: 'manual' },
      entry: 'w',
      nodes: [{ id: 'w', type: 'wait', duration: { days }, next: null }],
    });
    const wf = await ok<{ id: string }>('createWorkflow', {
      name: 'Versions',
      definition: flow(1),
    });
    await ok('updateWorkflow', { id: wf.id, definition: flow(2) });
    const versions = await ok<{ version: number; current: boolean }[]>('workflowVersions', {
      id: wf.id,
    });
    expect(versions.map((v) => [v.version, v.current])).toEqual([
      [2, true],
      [1, false],
    ]);
    const back = await ok<{ version: number; definition: unknown }>('restoreWorkflowVersion', {
      id: wf.id,
      version: 1,
    });
    expect(back).toMatchObject({ version: 3, definition: flow(1) });
    expect((await call('restoreWorkflowVersion', { id: wf.id, version: 3 })).status).toBe(409);
    expect((await call('restoreWorkflowVersion', { id: wf.id })).status).toBe(400);

    expect(await ok('errorAutomation')).toBeNull();
    expect(await ok('setErrorAutomation', { workflowId: wf.id })).toBe(wf.id);
    expect(await ok('errorAutomation')).toBe(wf.id);
    expect((await call('setErrorAutomation', { workflowId: 'nope' })).status).toBe(404);
    expect(await ok('setErrorAutomation', { workflowId: '' })).toBeNull();

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('workflowVersions', { id: wf.id })).toBe(200);
    expect(await viewer('restoreWorkflowVersion', { id: wf.id, version: 2 })).toBe(403);
    expect(await viewer('setErrorAutomation', { workflowId: wf.id })).toBe(403);
  });

  it('weekly summary: choose who gets it, and send it now', async () => {
    const sent: { to: string; subject: string }[] = [];
    const plain = await owner();
    expect((await plain.call('sendDigestNow')).status).toBe(409); // no mailbox
    const { ok, call } = await owner({
      channels: {
        email: {
          send: (e) => {
            sent.push({ to: e.to, subject: e.subject });
            return Promise.resolve({ providerMessageId: e.messageId });
          },
        },
      },
    });
    expect(await ok('digestSettings')).toMatchObject({ on: false, nextAt: null });
    const team = await ok<{ id: string; email: string }[]>('users');
    const sam = team.find((u) => u.email === 'sam@bloom.example');
    const saved = await ok<{ on: boolean; nextAt: string | null }>('saveDigestSettings', {
      settings: { on: true, weekday: 1, at: '08:00', userIds: [sam?.id] },
    });
    expect(saved.on).toBe(true);
    expect(saved.nextAt).not.toBeNull();
    expect((await call('saveDigestSettings', { settings: { on: true } })).status).toBe(400);
    expect(await ok('sendDigestNow')).toEqual({ sent: 1 });
    expect(sent[0]?.to).toBe('sam@bloom.example');
  });

  it('backups: list, back up now, restore (owner only), and only in the app', async () => {
    const workspace = initWorkspace(tempDir('ops'), { name: 'Shop' });
    const { ok, call, ctx, base } = await owner({ workspace });
    expect(await ok('backups')).toEqual({ items: [], restorePending: null });
    const made = await ok<{ name: string; kind: string }>('backupNow');
    expect(made.kind).toBe('manual');
    const list = await ok<{ items: { name: string }[] }>('backups');
    expect(list.items.map((b) => b.name)).toEqual([made.name]);
    expect((await call('restoreBackup', { name: '../data/sam.sqlite' })).status).toBe(404);
    const staged = await ok<{ message: string }>('restoreBackup', { name: made.name });
    expect(staged.message).toContain('Restart SAM');
    expect(await ok('backups')).toMatchObject({ restorePending: made.name });
    expect(listAudit(ctx, { action: 'app.restoreBackup' }).items).toHaveLength(1);

    const admin = await teammate(ctx, base, 'admin');
    expect(await admin('backups')).toBe(200);
    expect(await admin('restoreBackup', { name: made.name })).toBe(403);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('backups')).toBe(403);
    expect(await staff('backupNow')).toBe(403);

    const outside = await owner();
    expect((await outside.call('backupNow')).body.error?.message).toContain('only');
  });
});

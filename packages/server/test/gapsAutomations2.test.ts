import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  createInboundWebhook,
  createSegment,
  createTicket,
  createWorkflow,
  feedStatus,
  setWorkflowStatus,
  signWebhookBody,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { makeCtx } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

interface Table {
  id: string;
  name: string;
  rows: number;
  columns: { key: string; label: string }[];
}

describe('app API: tables, shared values and files', () => {
  it('keeps lookup tables', async () => {
    const { ok, call, ctx, base } = await owner();
    const t = await ok<Table>('createLookupTable', { name: 'Areas', columns: ['Area', 'Who'] });
    const row = await ok<{ id: string }>('saveLookupRow', {
      tableId: t.id,
      values: { area: 'North', who: 'Mia' },
    });
    await ok('saveLookupRow', { tableId: t.id, id: row.id, values: { area: 'North', who: 'Leo' } });
    expect(await ok('importLookupRows', { id: t.id, data: 'Area,Who\nSouth,Zoe' })).toEqual({
      added: 1,
    });
    expect(await ok('lookupTable', { id: t.id, search: 'leo', offset: 0 })).toMatchObject({
      total: 1,
      items: [{ values: { who: 'Leo' } }],
    });
    expect(await ok('lookupTable', { id: t.id })).toMatchObject({ total: 2 });
    expect(await ok('exportLookupTable', { id: t.id })).toEqual({
      filename: 'Areas.csv',
      csv: 'Area,Who\r\nNorth,Leo\r\nSouth,Zoe\r\n',
    });
    await ok('updateLookupTable', { id: t.id, patch: { name: 'Regions' } });
    await ok('deleteLookupRow', { tableId: t.id, id: row.id });
    const two = await ok<Table>('createLookupTable', { name: 'Plans', data: 'Plan\nGold' });
    expect(await ok('lookupTables')).toMatchObject([
      { name: 'Plans', rows: 1 },
      { name: 'Regions', rows: 1 },
    ]);
    await ok('deleteLookupTable', { id: two.id });
    expect((await call('lookupTable', { id: two.id })).status).toBe(404);

    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('lookupTable', { id: t.id })).toBe(200);
    expect(await viewer('exportLookupTable', { id: t.id })).toBe(200);
    for (const op of [
      'createLookupTable',
      'saveLookupRow',
      'importLookupRows',
      'deleteLookupTable',
    ]) {
      expect(await viewer(op, { id: t.id }), op).toBe(403);
    }
  });

  it('keeps shared values and refuses secrets', async () => {
    const { ok, call, ctx, base } = await owner();
    await ok('saveSharedValue', { name: 'Shop phone', value: '555' });
    expect(await ok('sharedValues')).toMatchObject([{ name: 'shop_phone', value: '555' }]);
    const bad = await call('saveSharedValue', { name: 'x', value: 'sk_live_abcdef123456' });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).not.toContain('sk_live');
    await ok('deleteSharedValue', { name: 'shop_phone' });
    expect(await ok('sharedValues')).toEqual([]);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('saveSharedValue', { name: 'a', value: 'b' })).toBe(403);
  });

  it('keeps files for the AI, and their text out of the activity log', async () => {
    const { ok, call, ctx, base } = await owner({
      model: { name: 'fake', chat: () => Promise.resolve({ content: 'Hello', toolCalls: [] }) },
    });
    const f = await ok<{ id: string }>('addKnowledgeFile', {
      name: 'costs.txt',
      data: 'Zebra vases cost us 40 pence',
      audience: 'team',
    });
    const t = createTicket(ctx, { subject: 'Zebra vases', body: 'Zebra vases?' });
    expect(await ok('draftTicketReply', { id: t.id })).toMatchObject({ files: [] });
    await ok('setKnowledgeFileAudience', { id: f.id, audience: 'customers' });
    expect(await ok('draftTicketReply', { id: t.id })).toMatchObject({ files: ['costs.txt'] });
    expect(await ok('knowledgeFiles')).toMatchObject([
      { name: 'costs.txt', audience: 'customers' },
    ]);
    expect(JSON.stringify(await ok('activity'))).not.toContain('40 pence');
    expect((await call('addKnowledgeFile', { name: 'a.txt', audience: 'team' })).status).toBe(400);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('addKnowledgeFile', {})).toBe(403);
    await ok('deleteKnowledgeFile', { id: f.id });
    expect(await ok('knowledgeFiles')).toEqual([]);
  });
});

const replying = (params: object) => ({
  trigger: { type: 'event', eventType: 'shop.order_placed' },
  entry: 'r',
  nodes: [{ id: 'r', type: 'action', action: 'reply_to_webhook', params, next: null }],
});

describe('incoming webhooks', () => {
  it('get the reply an automation chose, or the usual one', async () => {
    const registry = builtInActions();
    const { ctx, base } = await owner({ registry });
    const hook = createInboundWebhook(ctx, { name: 'Shop', eventType: 'shop.order_placed' });
    const post = (email: string) => {
      const body = JSON.stringify({ email, order: 7 });
      return fetch(`${base}/hooks/${hook.id}`, {
        method: 'POST',
        headers: { 'X-SAM-Signature': signWebhookBody(hook.secret, body) },
        body,
      });
    };
    const usual = await post('one@x.io');
    expect(usual.status).toBe(202);
    expect(Object.keys((await usual.json()) as object)).toEqual(['eventId']);

    const wf = createWorkflow(ctx, registry, {
      name: 'Json',
      definition: replying({ status: 201, body: '{"order": {{trigger.order}}}' }),
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const json = await post('two@x.io');
    expect(json.status).toBe(201);
    expect(json.headers.get('content-type')).toContain('application/json');
    expect(await json.json()).toEqual({ order: 7 });
    setWorkflowStatus(ctx, registry, wf.id, 'paused');

    const plain = createWorkflow(ctx, registry, {
      name: 'Text',
      definition: replying({ type: 'text', body: '<b>{{email}}</b>' }),
    });
    setWorkflowStatus(ctx, registry, plain.id, 'active');
    const text = await post('three@x.io');
    expect(text.headers.get('content-type')).toContain('text/plain');
    expect(text.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await text.text()).toBe('<b>three@x.io</b>');
  });
});

describe('the feeds job', () => {
  it('runs only when an automation has a feed', async () => {
    const ctx = makeCtx();
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        fetch: () => Promise.resolve(new Response('<rss><channel></channel></rss>')),
      },
    });
    const on = () => bg.connections.status(ctx).jobs.find((j) => j.name === 'feeds')?.active;
    expect(on()).toBe(false);
    const list = createSegment(ctx, {
      name: 'All',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'customer' },
    });
    const wf = createWorkflow(ctx, bg.registry, {
      name: 'News',
      definition: {
        trigger: { type: 'feed', url: 'http://93.184.216.34/feed', segmentId: list.id },
        entry: 'w',
        nodes: [{ id: 'w', type: 'wait', duration: { days: 1 }, next: null }],
      },
    });
    setWorkflowStatus(ctx, bg.registry, wf.id, 'active');
    expect(on()).toBe(true);
    await bg.runJob('feeds');
    expect(feedStatus(ctx, wf.id)).toMatchObject({ error: null });
  });
});

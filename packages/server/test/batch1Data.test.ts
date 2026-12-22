import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { getContact, listUsers, type ChatModel } from '@sam/core';
import { createSamMcpServer } from '../../mcp/src/server.js';
import { owner, teammate } from './kit.js';

const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: 'Hello there', toolCalls: [] }),
};

const contact = (firstName: string, extra = {}) => ({
  contact: { firstName, email: `${firstName.toLowerCase()}@mail.example`, ...extra },
});

describe('data care over the app', () => {
  it('scores, assigns, labels, merges and looks after fields, with the right roles', async () => {
    const { ctx, ok, base } = await owner();
    const staff = await teammate(ctx, base, 'staff');
    const viewer = await teammate(ctx, base, 'viewer');
    const a = await ok<{ id: string }>('createContact', contact('Aya'));
    const b = await ok<{ id: string }>('createContact', contact('Ayah'));

    const quality = await ok<{ type: string; total: number }[]>('dataQuality', { days: 90 });
    expect(quality.map((q) => q.type)).toEqual(['contact', 'company', 'deal']);
    const list = await ok<{ items: { id: string }[] }>('dataQualityRecords', {
      type: 'contact',
      issue: 'missing:phone',
    });
    expect(list.items.map((r) => r.id)).toContain(a.id);
    const me = listUsers(ctx)[0]?.id;
    await ok('assignOwner', { type: 'contact', ids: [a.id], ownerId: me });
    expect(getContact(ctx, a.id).ownerId).toBe(me);

    expect(await staff('changeLabels', { type: 'contact', ids: [a.id], add: ['VIP'] })).toBe(200);
    expect(await viewer('changeLabels', { type: 'contact', ids: [a.id], add: ['x'] })).toBe(403);
    expect(await ok('labels', { type: 'contact' })).toEqual([{ label: 'VIP', records: 1 }]);

    const groups = [{ keepId: a.id, mergeIds: [b.id, 'gone'] }];
    expect(await staff('mergeManyCompanies', { groups })).toBe(403);
    expect(await staff('mergeManyContacts', { groups: 'x' })).toBe(400);
    expect(await ok('mergeManyContacts', { groups })).toMatchObject({
      merged: 1,
      failed: [{ mergeId: 'gone' }],
    });

    const field = await ok<{ id: string }>('defineCustomField', {
      field: { objectType: 'contact', key: 'shoe', label: 'Shoe', type: 'text' },
    });
    expect(await ok('customFieldUses', { id: field.id })).toEqual({ uses: [], records: 0 });
    expect(await staff('deleteCustomField', { id: field.id })).toBe(403);
    expect(
      await ok('updateCustomField', { id: field.id, patch: { label: 'Shoe size' } }),
    ).toMatchObject({ label: 'Shoe size' });
    expect(await ok('deleteCustomField', { id: field.id })).toEqual({ records: 0 });
    expect(
      await ok('mergeManyCompanies', { groups: [{ keepId: 'x', mergeIds: ['y'] }] }),
    ).toMatchObject({ merged: 0 });
  });

  it('undoes what the AI changed', async () => {
    const { ctx, ok } = await owner({ model });
    const ann = await ok<{ id: string }>('createContact', contact('Anya'));
    await ok('applyChanges', {
      changes: [
        { tool: 'update_contact', args: { contact: 'anya@mail.example', firstName: 'Tanya' } },
      ],
    });
    const wide = { from: '2020-01-01T00:00:00Z', to: '2030-01-01T00:00:00Z' };
    const plan = await ok<{ items: { back: string; kept: null }[] }>('previewAiUndo', wide);
    expect(plan.items).toMatchObject([{ back: 'Anya', kept: null }]);
    await ok('undoAiChanges', wide);
    expect(getContact(ctx, ann.id).firstName).toBe('Anya');
  });
});

describe('one stop button for all AI', () => {
  it('stops the assistant and AI apps outside SAM, and only an owner or admin may press it', async () => {
    const { ctx, call, ok, base } = await owner({ model });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('setAiStopped', { stopped: true })).toBe(403);
    expect(await ok('aiStopped')).toBeNull();

    const user = listUsers(ctx).find((u) => u.role === 'owner');
    if (user === undefined) throw new Error('no owner');
    const server = createSamMcpServer({ ctx, user, clientName: 'Claude Desktop' });
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    const waiting = new Map<number, (m: JSONRPCMessage) => void>();
    client.onmessage = (m) => {
      if ('id' in m && typeof m.id === 'number') waiting.get(m.id)?.(m);
    };
    await server.connect(serverSide);
    await client.start();
    let n = 0;
    const tool = async (name: string, args: object) => {
      const id = (n += 1);
      const answer = new Promise<JSONRPCMessage>((r) => waiting.set(id, r));
      await client.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      return JSON.stringify(await answer);
    };
    expect(await tool('find_contacts', { search: 'a' })).not.toContain('switched off');

    await ok('setAiStopped', { stopped: true });
    expect(await ok('aiStopped')).toMatchObject({ by: user.name });
    const off = 'All AI is switched off';
    for (const [op, args] of [
      ['ask', { request: 'Hi' }],
      ['applyChanges', { changes: [{ tool: 'create_task', args: { title: 'x' } }] }],
      ['aiDownload', {}],
    ] as const) {
      const r = await call(op, args);
      expect(r.status, op).toBe(409);
      expect(r.body.error?.message, op).toContain(off);
    }
    expect(await ok('aiWarm')).toEqual({ warming: false });
    // Reading, changing and asking how a change went.
    expect(await tool('find_contacts', { search: 'a' })).toContain(off);
    expect(await tool('create_task', { title: 'x' })).toContain(off);
    expect(await tool('change_status', { id: 'x' })).toContain(off);

    await ok('setAiStopped', { stopped: false });
    expect(await ok('ask', { request: 'Hi' })).toMatchObject({ reply: 'Hello there' });
    expect(await tool('create_task', { title: 'x' })).toContain('Sent to SAM for approval');
  });

  it('tells the editor which steps wait for an OK', async () => {
    const { ok } = await owner();
    expect(
      await ok('aiReviewSteps', {
        definition: {
          trigger: { type: 'manual' },
          entry: 'w',
          nodes: [
            {
              id: 'w',
              type: 'action',
              action: 'ai_write',
              params: { instructions: 'x' },
              next: 's',
            },
            {
              id: 's',
              type: 'action',
              action: 'send_sms',
              params: { text: '{{steps.w.text}}' },
              next: null,
            },
          ],
        },
      }),
    ).toEqual([{ nodeId: 's', waits: true }]);
  });
});

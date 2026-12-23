import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { listUsers, type ChatModel } from '@sam/core';
import { createSamMcpServer } from '../../mcp/src/server.js';
import { owner, teammate } from './kit.js';

/** Writes "Ann is a lead." a word at a time; "wait" waits until the screen is closed. */
const model: ChatModel = {
  name: 'fake',
  chat: (messages, options) => {
    const asked = messages.at(-1)?.content ?? '';
    if (asked === 'wait') {
      return new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new Error('stopped'));
        });
      });
    }
    if (asked.includes('all fine')) {
      return Promise.resolve({ content: 'Short and friendly', toolCalls: [] });
    }
    if (asked === 'break') return Promise.reject(new Error('secret inner detail'));
    options?.onText?.('Ann is ');
    options?.onText?.('Ann is a lead.');
    return Promise.resolve({ content: 'Ann is a lead.', toolCalls: [] });
  },
};

const lines = async (res: Response) =>
  (await res.text())
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('the AI chat over the app', () => {
  it('sends the answer in pieces when the screen asks for it, and notes the question', async () => {
    const { ok, base, call, ctx } = await owner({ model });
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
      body: JSON.stringify({ email: 'sam@bloom.example', password: 'correct horse battery' }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const stream = (op: string, args: unknown, signal?: AbortSignal) =>
      fetch(`${base}/api/${op}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SAM-Request': '1',
          Accept: 'application/x-ndjson',
          Cookie: cookie,
        },
        body: JSON.stringify(args),
        ...(signal === undefined ? {} : { signal }),
      });
    const got = await lines(await stream('ask', { request: 'Who is Ann?' }));
    expect(got[0]).toEqual({ progress: { kind: 'text', text: 'Ann is' } });
    expect(got.at(-1)).toMatchObject({ result: { reply: 'Ann is a lead.', changes: [] } });
    expect(await lines(await stream('ask', { request: 'break' }))).toEqual([
      { error: { code: 'INTERNAL', message: 'Something went wrong' }, status: 500 },
    ]);
    expect(await lines(await stream('ask', { request: ' ' }))).toMatchObject([{ status: 400 }]);
    // An operation that makes a change always answers in one piece.
    expect(await (await stream('setAiLogDays', { days: 30 })).json()).toEqual({ result: 30 });

    // Closing the screen stops the AI.
    const closing = new AbortController();
    const waiting = await stream('ask', { request: 'wait' }, closing.signal);
    closing.abort();
    await expect(waiting.text()).rejects.toThrow();
    const problems = async () =>
      (await ok<{ items: { problem: string | null }[] }>('aiQuestions')).items.map(
        (q) => q.problem,
      );
    for (let i = 0; i < 50 && (await problems()).length < 4; i += 1)
      await new Promise((r) => setTimeout(r, 20));
    expect((await problems())[0]).toBe('Closed before the answer was ready');

    expect((await call('ask', { request: 'Who is Ann?' })).status).toBe(200);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('ask', { request: 'Who is Ann?' })).toBe(200);
    const log = await ok<{ items: { userName: string }[]; days: number }>('aiQuestions');
    expect(log).toMatchObject({ days: 30 });
    expect(log.items[0]?.userName).toBe('staff');
    for (const op of ['aiQuestions', 'aiMemories', 'aiTests', 'aiStyle', 'aiPrivacyFields'])
      expect(await staff(op)).toBe(403);
  });

  it('keeps memories, the style, private fields and test questions', async () => {
    const { ok, call } = await owner({ model });
    const m = await ok<{ id: string }>('saveAiMemory', { text: 'Closed on Mondays' });
    await ok('saveAiMemory', { id: m.id, text: 'Closed on Sundays' });
    expect(await ok('aiMemories')).toMatchObject([{ text: 'Closed on Sundays', savedBy: 'Sam' }]);
    await ok('deleteAiMemory', { id: m.id });
    expect(await ok('aiMemories')).toEqual([]);

    expect(await ok('suggestAiStyle', { samples: 'Hello Zed, all fine.' })).toMatchObject({
      samples: 1,
    });
    await ok('saveAiStyle', { note: 'Short.' });
    expect(await ok('aiStyle')).toMatchObject({ note: 'Short.' });
    expect(await ok('saveAiStyle', {})).toBeNull();

    const fields = await ok<{ id: string; private: boolean }[]>('setAiPrivateFields', {
      ids: ['contact:@phone'],
    });
    expect(fields).toContainEqual({ id: 'contact:@phone', label: 'Contact: Phone', private: true });
    expect(await ok('aiPrivacyFields')).toEqual(fields);

    const t = await ok<{ id: string }>('saveAiTest', {
      test: { question: 'Who is Ann?', expects: ['lead'] },
    });
    expect(await ok('runAiTest', { id: t.id })).toMatchObject({ lastRun: { passed: true } });
    expect(await ok('aiTests')).toHaveLength(1);
    await ok('deleteAiTest', { id: t.id });
    expect((await call('runAiTest', { id: t.id })).status).toBe(404);
  });

  it('hides private details from AI apps outside SAM, and lets them add no memories', async () => {
    const { ctx, ok } = await owner({ model });
    const ann = (await ok<{ items: { id: string; email: string }[] }>('contacts')).items.find(
      (c) => c.email === 'ann@lee.example',
    );
    await ok('addNote', { note: { contactId: ann?.id, body: 'Card 4111 1111 1111 1111' } });
    await ok('setAiPrivateFields', { ids: ['contact:@phone'] });
    const user = listUsers(ctx).find((u) => u.role === 'owner');
    if (user === undefined) throw new Error('no owner');
    const server = createSamMcpServer({ ctx, user, clientName: 'Claude Desktop' });
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    const waiting = new Map<number, (m: JSONRPCMessage) => void>();
    client.onmessage = (m) => {
      if ('id' in m && typeof m.id === 'number') waiting.get(m.id)?.(m);
    };
    await client.start();
    await server.connect(serverSide);
    let id = 0;
    const request = async (method: string, params: Record<string, unknown>) => {
      const answer = new Promise<JSONRPCMessage>((r) => waiting.set((id += 1), r));
      await client.send({ jsonrpc: '2.0', id, method, params });
      return JSON.stringify(await answer);
    };
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 't', version: '1' },
    });
    const seen = await request('tools/call', {
      name: 'get_contact',
      arguments: { contact: 'Ann Lee' },
    });
    expect(seen).toContain('[card number hidden]');
    expect(seen).toContain('[Phone hidden]');
    expect(seen).not.toMatch(/4111|900111/);
    expect(await request('tools/list', {})).not.toContain('"remember"');
    await server.close();
  });
});

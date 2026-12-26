import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { expect, it } from 'vitest';
import { createContact, createFirstOwner, createTask, seedEvalWorkspace } from '@sam/core';
import { createSamMcpServer } from '../src/server.js';
import { makeCtx } from '../../core/test/helpers.js';

it('tells the app how to speak, and keeps every lookup short', async () => {
  const ctx = makeCtx();
  seedEvalWorkspace(ctx);
  const user = createFirstOwner(ctx, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  for (let i = 0; i < 60; i++) {
    createContact(ctx, { firstName: `Person ${String(i)}`, email: `p${String(i)}@x.example` });
    createTask(ctx, { title: `Job ${String(i)} ${'long '.repeat(30)}` });
  }
  const [client, side] = InMemoryTransport.createLinkedPair();
  const server = createSamMcpServer({ ctx, user });
  let settle: (m: JSONRPCMessage) => void = () => undefined;
  client.onmessage = (m) => {
    settle(m);
  };
  await server.connect(side);
  await client.start();
  let id = 0;
  const ask = (method: string, params: Record<string, unknown>) =>
    new Promise<{ result: Record<string, unknown> }>((resolve) => {
      settle = (m) => {
        resolve(m as never);
      };
      void client.send({ jsonrpc: '2.0', id: ++id, method, params });
    });
  const hello = await ask('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  expect(hello.result.instructions).toMatch(/speaking with you, answer in one or two short/);
  expect(hello.result.instructions).toMatch(/Never read out ids/);
  for (const name of ['find_contacts', 'list_tasks', 'business_numbers', 'list_tickets']) {
    const r = await ask('tools/call', { name, arguments: {} });
    const [first] = r.result.content as { text: string }[];
    expect(r.result.isError, name).not.toBe(true);
    // About a page of text at most: more could not be said in a sentence or two.
    expect(first?.text.length, name).toBeLessThan(6500);
  }
  await server.close();
});

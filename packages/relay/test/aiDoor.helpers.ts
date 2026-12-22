import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { publishAiDoor, saveAiDoor, type AiDoor, type OutgoingEmail } from '@sam/core';
import { connected } from './batch4Forms.helpers.js';

export const DOOR: AiDoor = {
  on: true,
  facts: true,
  booking: true,
  quote: true,
  lookup: true,
  support: true,
  perDay: 10,
  about: 'Flowers <for> every day',
  phone: '020 1234',
  email: 'hi@bloom.example',
  website: 'https://bloom.example',
  address: true,
  hours: true,
  prices: true,
  productIds: [],
};

const VERSION = '2026-07-28';
const META = 'io.modelcontextprotocol';

/** One request of the newest protocol version, with every header it needs. */
export const modern = (
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) => ({
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': VERSION,
    'Mcp-Method': method,
    ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
    ...headers,
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        [`${META}/protocolVersion`]: VERSION,
        [`${META}/clientInfo`]: { name: 'Helper', version: '1' },
        [`${META}/clientCapabilities`]: {},
      },
    },
  }),
});

export interface Reply {
  status: number;
  headers: Headers;
  body: {
    id?: unknown;
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  } | null;
}

/** A business whose front door is open, and an assistant at it. */
export async function atTheDoor(door: Partial<AiDoor> = {}) {
  const t = await connected();
  // The relay reads the real clock; here it has the same time as the app.
  vi.useFakeTimers({ toFake: ['Date'], now: t.ctx.now() });
  const open = async (change: Partial<AiDoor> = door) => {
    saveAiDoor(t.ctx, { ...DOOR, ...change });
    await publishAiDoor(t.ctx, t.fetchImpl, { now: true });
  };
  await open();
  const post = async (init: RequestInit): Promise<Reply> => {
    const r = await t.fetchImpl(`${t.base}/mcp`, init);
    const raw = await r.text();
    return {
      status: r.status,
      headers: r.headers,
      body: raw === '' ? null : (JSON.parse(raw) as Reply['body']),
    };
  };
  const use = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await post(modern('tools/call', { name, arguments: args }));
    const result = r.body?.result as { content: { text: string }[]; isError: boolean };
    return { text: result.content[0]?.text ?? '', failed: result.isError };
  };
  /** Asks, and returns the reference the answer comes under. */
  const ask = async (name: string, args: Record<string, unknown>) => {
    const { text, failed } = await use(name, args);
    if (failed) throw new Error(text);
    return /Reference: (\S+)/.exec(text)?.[1] ?? '';
  };
  const sent: OutgoingEmail[] = [];
  const email = {
    send: (m: OutgoingEmail) => {
      sent.push(m);
      return Promise.resolve({ providerMessageId: randomUUID() });
    },
  };
  return { ...t, open, post, use, ask, sent, email };
}

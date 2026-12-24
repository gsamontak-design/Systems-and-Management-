import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import type { AiMessage, ChatModel, OutgoingSms, SmsTransport, ToolSpec } from '@sam/core';
import { fakeShop } from './batch2Agents.fakeApp.js';

/** A model that answers with what `reply` gives, and remembers what it was asked. */
export function fakeAi(reply: (system: string, user: string) => unknown) {
  const asked: string[] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      const system = messages[0]?.content ?? '';
      const user = messages.at(-1)?.content ?? '';
      asked.push(`${system}\n${user}`);
      const r = reply(system, user);
      return Promise.resolve({
        content: typeof r === 'string' ? r : JSON.stringify(r),
        toolCalls: [],
      });
    },
  };
  return { model, asked };
}

export function fakeTexts() {
  const t = {
    sent: [] as OutgoingSms[],
    fail: null as string | null,
    send: (sms: OutgoingSms) => {
      if (t.fail !== null) return Promise.reject(new Error(t.fail));
      t.sent.push(sms);
      return Promise.resolve({ providerMessageId: `SM${String(t.sent.length)}` });
    },
  };
  return t satisfies SmsTransport;
}

/** The small shop app of the agents' tests, reached without any network. */
export function shopFetch() {
  const used: string[] = [];
  const get: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { method, params } = (await request.clone().json()) as {
      method: string;
      params?: { name?: string };
    };
    if (method === 'tools/call') used.push(params?.name ?? '');
    const transport = new WebStandardStreamableHTTPServerTransport({});
    await fakeShop().connect(transport);
    return transport.handleRequest(request);
  };
  return { fetch: get, used };
}

/** A model that gives these replies in turn, and keeps the tools and messages it was shown. */
export function scripted(...replies: (string | [tool: string, args: unknown])[]) {
  const seen: { messages: AiMessage[]; tools: ToolSpec[] }[] = [];
  const model: ChatModel = {
    name: 'fake',
    chat: (messages, options) => {
      seen.push({ messages: [...messages], tools: options?.tools ?? [] });
      const next = replies.shift() ?? 'Finished.';
      return Promise.resolve(
        typeof next === 'string'
          ? { content: next, toolCalls: [] }
          : { content: '', toolCalls: [{ id: 'x', name: next[0], arguments: next[1] }] },
      );
    },
  };
  return { model, seen };
}

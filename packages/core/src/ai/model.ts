import { SamError } from '../errors.js';

/**
 * Talking to the AI that runs on the client's own computer. Two kinds of local servers are
 * supported: Ollama (the default, one-click install) and any server with the OpenAI chat
 * format (llama.cpp's llama-server, LM Studio). Nothing here calls the internet: the
 * address must be on this computer.
 */
export interface AiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** On assistant messages: the tools the model asked to use. */
  toolCalls?: ToolCall[];
  /** On tool messages: which call this answers. */
  toolCallId?: string;
  toolName?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

export interface ChatOptions {
  tools?: ToolSpec[];
  /** Asks for JSON matching this schema instead of free text. */
  jsonSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  /** Longest answer, in tokens. Default 700. */
  maxTokens?: number;
  /** Called as the model writes, each time with all of its text so far. */
  onText?: (soFar: string) => void;
  /**
   * These are only SAM's own instructions, nothing about customers: the engine may keep what
   * it read on disk, so the next start need not read it again.
   */
  keep?: boolean;
  /** Does nothing when SAM's own engine already keeps what it read of these instructions. */
  ifUnread?: boolean;
}

export interface ChatReply {
  content: string;
  toolCalls: ToolCall[];
}

export interface ChatModel {
  /** The model's name, e.g. "granite4.2:8b". */
  name: string;
  chat: (messages: AiMessage[], options?: ChatOptions) => Promise<ChatReply>;
  /** Where somebody is in the line for the AI (see line.ts). */
  state?: (who: string) => { ahead: number | null; seconds: number | null };
  /** Ends night work that is being answered now. */
  stepAside?: () => void;
}

export interface LocalModelConfig {
  /** e.g. http://127.0.0.1:11434 for Ollama, http://127.0.0.1:8080 for llama-server. */
  baseUrl?: string;
  model: string;
  /**
   * How much text the model reads at once. Smaller uses less memory.
   * Default 16384: SAM's instructions and tools alone are over 9,000 tokens.
   */
  contextTokens?: number;
  /** Per answer. Default 120 seconds (a cold start loads the model first). */
  timeoutMs?: number;
  /** Sent as a bearer token (SAM's own engine needs one). */
  apiKey?: string;
  fetch?: typeof fetch;
}

/** Only addresses on this computer: SAM's AI never leaves the device. */
export function assertLocalUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new SamError('VALIDATION', `"${url}" is not an address`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (
    (u.protocol !== 'http:' && u.protocol !== 'https:') ||
    !(host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host))
  ) {
    throw new SamError('VALIDATION', 'The AI must run on this computer (localhost)');
  }
  return u.origin;
}

/** Removes reasoning blocks some models print before their answer. */
export function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .trim();
}

/**
 * Small models sometimes write a tool call as text instead of using the tool format, e.g.
 * `<tool_call>{"name": "...", "arguments": {...}}</tool_call>` or a bare JSON list. These are
 * picked up so the request still works.
 */
export function toolCallsInText(text: string): ToolCall[] {
  const marked = /<\|?tool_call\|?>\s*([\s\S]*?)(?:<\/tool_call>|$)/.exec(text)?.[1];
  const candidate = (marked ?? text).trim();
  if (!candidate.startsWith('{') && !candidate.startsWith('[')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const calls: ToolCall[] = [];
  for (const [i, item] of list.entries()) {
    if (typeof item !== 'object' || item === null) return [];
    const o = item as Record<string, unknown>;
    const name = o.name;
    if (typeof name !== 'string') return [];
    calls.push({ id: `text_${String(i)}`, name, arguments: o.arguments ?? o.parameters ?? {} });
  }
  return calls;
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return { _unreadable: raw };
  }
}

type Json = Record<string, unknown>;

/** Reads an answer sent in pieces: a line of JSON each (Ollama) or "data: {...}" lines (OpenAI). */
async function readPieces(res: Response, onPiece: (piece: Json) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = '';
  const take = (line: string) => {
    const json = line.replace(/^data:/, '').trim();
    if (json.startsWith('{')) onPiece(JSON.parse(json) as Json);
  };
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    lines.forEach(take);
  }
  take(rest);
}

async function post(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  apiKey?: string,
  /** Set when the answer comes in pieces; the last thing returned is then empty. */
  onPiece?: (piece: Json) => void,
): Promise<Json> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const failed = (error: unknown) => {
    if (timeout.aborted) {
      return new SamError(
        'CONFLICT',
        `The local AI took longer than ${String(Math.round(timeoutMs / 1000))} seconds to answer. Try a shorter request, or close other busy apps.`,
        { cause: error },
      );
    }
    return new SamError(
      'CONFLICT',
      'The local AI is not running. Open Ollama (or your AI app) and try again.',
      { cause: error },
    );
  };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
      },
      body: JSON.stringify(body),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    });
  } catch (error) {
    throw failed(error);
  }
  if (res.ok && onPiece !== undefined) {
    let problem: unknown;
    try {
      await readPieces(res, (piece) => {
        problem ??= piece.error;
        onPiece(piece);
      });
    } catch (error) {
      throw failed(error);
    }
    if (problem !== undefined) {
      throw new SamError('CONFLICT', `The local AI stopped: ${errorText(problem)}`);
    }
    return {};
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = errorText(json.error);
    if (res.status === 404 && /model/i.test(message)) {
      throw new SamError('CONFLICT', `The AI model isn't downloaded yet (${message})`);
    }
    throw new SamError(
      'CONFLICT',
      `The local AI answered ${String(res.status)}${message === '' ? '' : `: ${message}`}`,
    );
  }
  return json;
}

const errorText = (e: unknown) =>
  typeof e === 'string' ? e : ((e as { message?: string } | undefined)?.message ?? '');

const toolsFormat = (tools: ToolSpec[] | undefined) =>
  tools === undefined || tools.length === 0
    ? undefined
    : tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));

/** Ollama's own chat API (reasoning off, for quick and steady answers). */
export function createOllamaModel(config: LocalModelConfig): ChatModel {
  const base = assertLocalUrl(config.baseUrl ?? 'http://127.0.0.1:11434');
  const fetchImpl = config.fetch ?? fetch;
  return {
    name: config.model,
    chat: async (messages, options = {}) => {
      const tools = toolsFormat(options.tools);
      interface Message {
        content?: string;
        tool_calls?: { function?: { name?: string; arguments?: unknown } }[];
      }
      const { onText } = options;
      const whole = { content: '', tool_calls: [] as NonNullable<Message['tool_calls']> };
      const json = await post(
        fetchImpl,
        `${base}/api/chat`,
        {
          model: config.model,
          stream: onText !== undefined,
          think: false,
          keep_alive: '15m',
          // A cap on each answer, so a model that starts repeating itself stops.
          options: {
            temperature: 0,
            num_ctx: config.contextTokens ?? 16_384,
            num_predict: options.maxTokens ?? 700,
          },
          messages: messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.toolCalls === undefined
              ? {}
              : {
                  tool_calls: m.toolCalls.map((c) => ({
                    function: { name: c.name, arguments: c.arguments },
                  })),
                }),
            ...(m.toolName === undefined ? {} : { tool_name: m.toolName }),
          })),
          ...(tools === undefined ? {} : { tools }),
          ...(options.jsonSchema === undefined ? {} : { format: options.jsonSchema }),
        },
        config.timeoutMs ?? 120_000,
        options.signal,
        undefined,
        onText === undefined
          ? undefined
          : (piece) => {
              const part = (piece.message ?? {}) as Message;
              whole.tool_calls.push(...(part.tool_calls ?? []));
              if ((part.content ?? '') === '') return;
              whole.content += part.content ?? '';
              onText(whole.content);
            },
      );
      const message = onText === undefined ? ((json.message ?? {}) as Message) : whole;
      const content = stripThinking(message.content ?? '');
      const toolCalls = (message.tool_calls ?? [])
        .filter((c) => typeof c.function?.name === 'string')
        .map((c, i) => ({
          id: `call_${String(i)}`,
          name: c.function?.name ?? '',
          arguments: parseArguments(c.function?.arguments),
        }));
      return {
        content,
        toolCalls:
          toolCalls.length > 0 || tools === undefined ? toolCalls : toolCallsInText(content),
      };
    },
  };
}

/** One piece of an answer in the OpenAI format. */
interface Delta {
  content?: string | null;
  tool_calls?: {
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }[];
}

/** Any local server with the OpenAI chat format, e.g. llama.cpp's llama-server. */
export function createOpenAiCompatibleModel(config: LocalModelConfig): ChatModel {
  const base = assertLocalUrl(config.baseUrl ?? 'http://127.0.0.1:8080');
  const fetchImpl = config.fetch ?? fetch;
  return {
    name: config.model,
    chat: async (messages, options = {}) => {
      const tools = toolsFormat(options.tools);
      const { onText } = options;
      /** The answer put together from its pieces; a tool call's settings come in pieces too. */
      const whole = {
        content: '',
        tool_calls: [] as { id?: string; function: { name: string; arguments: string } }[],
      };
      const json = await post(
        fetchImpl,
        `${base}/v1/chat/completions`,
        {
          model: config.model,
          temperature: 0,
          ...(onText === undefined ? {} : { stream: true }),
          // A cap on each answer, so a model that starts repeating itself stops (as with Ollama).
          max_tokens: options.maxTokens ?? 700,
          messages: messages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.toolCalls === undefined
              ? {}
              : {
                  tool_calls: m.toolCalls.map((c) => ({
                    id: c.id,
                    type: 'function',
                    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                  })),
                }),
            ...(m.toolCallId === undefined ? {} : { tool_call_id: m.toolCallId }),
          })),
          ...(tools === undefined ? {} : { tools }),
          ...(options.jsonSchema === undefined
            ? {}
            : {
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'answer', schema: options.jsonSchema },
                },
              }),
        },
        config.timeoutMs ?? 120_000,
        options.signal,
        config.apiKey,
        onText === undefined
          ? undefined
          : (piece) => {
              const delta = (piece.choices as { delta?: Delta }[] | undefined)?.[0]?.delta;
              for (const c of delta?.tool_calls ?? []) {
                const at = (whole.tool_calls[c.index ?? 0] ??= {
                  function: { name: '', arguments: '' },
                });
                if (c.id !== undefined) at.id = c.id;
                at.function.name += c.function?.name ?? '';
                at.function.arguments += c.function?.arguments ?? '';
              }
              if ((delta?.content ?? '') === '') return;
              whole.content += delta?.content ?? '';
              onText(whole.content);
            },
      );
      const choice =
        onText === undefined
          ? ((json.choices as { message?: unknown }[] | undefined)?.[0]?.message as
              | {
                  content?: string | null;
                  tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
                }
              | undefined)
          : whole;
      const content = stripThinking(choice?.content ?? '');
      const toolCalls = (choice?.tool_calls ?? [])
        .filter((c) => typeof c.function?.name === 'string')
        .map((c, i) => ({
          id: c.id ?? `call_${String(i)}`,
          name: c.function?.name ?? '',
          arguments: parseArguments(c.function?.arguments),
        }));
      return {
        content,
        toolCalls:
          toolCalls.length > 0 || tools === undefined ? toolCalls : toolCallsInText(content),
      };
    },
  };
}

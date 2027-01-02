import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { z } from 'zod';
import { forOutsideAi, noteWayOut } from '../security/wayOut.js';
import { isSamError, SamError } from '../errors.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';

/**
 * Talks to another app through MCP (Model Context Protocol): a program on this computer over
 * its standard input and output, or an https address. One short session per use: say hello,
 * ask, close. Only the client half of the official SDK is missing from SAM's packages, so
 * this speaks the few messages needed; the tests run it against the official server.
 * Everything that comes back is untrusted: it is checked here for shape and size only.
 */
export interface McpDeps extends PublicFetchDeps {
  /** How long one question may take. Default 60 seconds. */
  timeoutMs?: number;
}

export interface McpAddress {
  name: string;
  command: string | null;
  args: string[];
  url: string | null;
  token: string | null;
}

export type McpAsk = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const VERSION = '2025-06-18';
const MAX_BYTES = 2 * 1024 * 1024;

const answer = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** The answer to question `id` in a message, or undefined when it is about something else. */
function answerTo(app: string, id: number, message: unknown): { result: unknown } | undefined {
  const m = answer.safeParse(message);
  if (!m.success || m.data.id !== id) return undefined;
  if (m.data.error !== undefined) {
    throw new SamError('CONFLICT', `${app} answered: ${m.data.error.message.slice(0, 300)}`);
  }
  return { result: m.data.result };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** An address on this computer, which the owner can only mean on purpose. */
export function isThisComputer(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

const tooBig = (app: string) => new SamError('CONFLICT', `${app} sent too much at once`);
const tooSlow = (app: string) => new SamError('CONFLICT', `${app} took too long to answer`);

/** Reads an answer that comes as one JSON message or as a stream of events. */
async function readAnswer(app: string, id: number, res: Response): Promise<{ result: unknown }> {
  const events = /^text\/event-stream/i.test(res.headers.get('content-type') ?? '');
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  // Leaving the loop closes the connection, so a stream that stays open doesn't hold us up.
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BYTES) throw tooBig(app);
    text += decoder.decode(chunk, { stream: true });
    if (!events) continue;
    const parts = text.split(/\r?\n\r?\n/);
    text = parts.pop() ?? '';
    for (const part of parts) {
      const data = [...part.matchAll(/^data: ?(.*)$/gm)].map((m) => m[1]).join('\n');
      const found = answerTo(app, id, parse(data));
      if (found !== undefined) return found;
    }
  }
  const found = events ? undefined : answerTo(app, id, parse(text));
  if (found === undefined) throw new SamError('CONFLICT', `${app} did not give a usable answer`);
  return found;
}

function overWeb(app: McpAddress, address: string, deps: McpDeps, signal: AbortSignal) {
  const url = new URL(address);
  const local = isThisComputer(url);
  let session: string | null = null;
  const send = (body: unknown): Promise<Response> => {
    const init = {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': VERSION,
        ...(app.token === null ? {} : { Authorization: `Bearer ${app.token}` }),
        ...(session === null ? {} : { 'Mcp-Session-Id': session }),
      },
    };
    return local
      ? (deps.fetch ?? fetch)(url, { ...init, redirect: 'manual' })
      : publicFetch(url, init, deps);
  };
  return {
    ask: async (id: number, message: unknown) => {
      const res = await send(message);
      if (!res.ok) {
        await res.body?.cancel();
        throw new SamError(
          'CONFLICT',
          res.status === 401 || res.status === 403
            ? `${app.name} refused the access token`
            : `${app.name} answered with error ${String(res.status)}`,
        );
      }
      session = res.headers.get('mcp-session-id') ?? session;
      return readAnswer(app.name, id, res);
    },
    tell: async (message: unknown) => {
      const res = await send(message);
      await res.body?.cancel();
    },
    close: () => undefined,
  };
}

/** Programs people install themselves live here; an app opened from the Dock doesn't look there. */
const PATH = [process.env.PATH ?? '', '/opt/homebrew/bin', '/usr/local/bin'].join(':');

function overProgram(app: McpAddress, command: string, signal: AbortSignal) {
  // What the program itself sends on can't be seen from here, so its start is on the list.
  noteWayOut(command, `The program of the connected app ${app.name}`, true);
  // Started directly, never through a shell, and told nothing about SAM's own settings.
  const child = spawn(command, app.args, {
    shell: false,
    cwd: homedir(),
    env: { PATH, HOME: homedir(), LANG: 'en_US.UTF-8' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let waiting: { id: number; ok: (v: { result: unknown }) => void; no: (e: Error) => void } | null =
    null;
  let gone: SamError | null = null;
  const stop = (error: SamError) => {
    gone ??= error;
    waiting?.no(gone);
    waiting = null;
    child.kill();
  };
  child.on('error', () => {
    stop(new SamError('VALIDATION', `“${command}” could not be started. Is it installed?`));
  });
  child.on('close', () => {
    stop(new SamError('CONFLICT', `${app.name} closed before it answered`));
  });
  // Writing to a program that has just closed: its close is reported above.
  child.stdin.on('error', () => undefined);
  const late = () => {
    stop(tooSlow(app.name));
  };
  signal.addEventListener('abort', late, { once: true });
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    text += chunk;
    if (text.length > MAX_BYTES) {
      stop(tooBig(app.name));
      return;
    }
    const lines = text.split('\n');
    text = lines.pop() ?? '';
    for (const line of lines) {
      if (waiting === null) continue;
      try {
        const found = answerTo(app.name, waiting.id, parse(line));
        if (found === undefined) continue;
        waiting.ok(found);
      } catch (error) {
        waiting.no(error as Error);
      }
      waiting = null;
    }
  });
  const write = (message: unknown) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  return {
    ask: (id: number, message: unknown) =>
      new Promise<{ result: unknown }>((ok, no) => {
        if (gone !== null) {
          no(gone);
          return;
        }
        waiting = { id, ok, no };
        write(message);
      }),
    tell: (message: unknown) => {
      write(message);
      return Promise.resolve();
    },
    close: () => {
      signal.removeEventListener('abort', late);
      child.kill();
    },
  };
}

/** Opens a session with an app, lets `work` ask its questions, and closes it. */
export function withMcp<T>(
  app: McpAddress,
  deps: McpDeps,
  work: (ask: McpAsk) => Promise<T>,
): Promise<T> {
  return forOutsideAi(`The connected app ${app.name}`, () => session(app, deps, work));
}

async function session<T>(
  app: McpAddress,
  deps: McpDeps,
  work: (ask: McpAsk) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(deps.timeoutMs ?? 60_000);
  const line =
    app.command === null
      ? overWeb(app, app.url ?? '', deps, signal)
      : overProgram(app, app.command, signal);
  let next = 0;
  const ask: McpAsk = async (method, params) => {
    next += 1;
    return (await line.ask(next, { jsonrpc: '2.0', id: next, method, params })).result;
  };
  try {
    await ask('initialize', {
      protocolVersion: VERSION,
      capabilities: {},
      clientInfo: { name: 'SAM', version: '1' },
    });
    await line.tell({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return await work(ask);
  } catch (error) {
    if (isSamError(error)) throw error;
    if (signal.aborted) throw tooSlow(app.name);
    throw new SamError('CONFLICT', `${app.name} could not be reached`, { cause: error });
  } finally {
    line.close();
  }
}

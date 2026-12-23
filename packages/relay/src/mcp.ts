import { assistantName } from './assistantName.js';
import { randomToken } from './crypto.js';

/**
 * The Model Context Protocol over HTTP, as small as it can be: one address, one question and
 * one answer per POST, nothing remembered in between. Speaks the version of 28 July 2026 (no
 * handshake, every request says who and what it is) and the ones before it (a handshake
 * first), because assistants move over at their own pace.
 * https://modelcontextprotocol.io/specification
 */
const LATEST = '2026-07-28';
const EARLIER = ['2025-11-25', '2025-06-18', '2025-03-26'];
const META = 'io.modelcontextprotocol';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  /** Only reads: assistants may then use it without asking their person first. */
  reads: boolean;
  run: (args: Record<string, unknown>, assistant: string) => Promise<ToolAnswer>;
}
export interface ToolAnswer {
  text: string;
  /** It didn't work; the text says why. */
  isError?: true;
}

export interface McpServer {
  name: string;
  instructions: string;
  tools: McpTool[];
}

type Id = string | number;
type Fields = Record<string, unknown>;
const fieldsOf = (v: unknown): Fields =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Fields) : {};

const send = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      ...extra,
    },
  });

const problem = (status: number, id: Id | null, code: number, message: string, data?: unknown) =>
  send(status, {
    jsonrpc: '2.0',
    ...(id === null ? {} : { id }),
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });

/** Header values that can't be plain ASCII come as =?base64?...?=. */
function headerValue(raw: string | null): string | null {
  const encoded = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(raw ?? '')?.[1];
  if (encoded === undefined) return raw;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Earlier versions say their name once; it comes back in the session id, so nothing is kept. */
const sessionFor = (name: string) =>
  `${btoa(String.fromCharCode(...new TextEncoder().encode(name)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')}.${randomToken(12)}`;
function nameInSession(session: string | null): string | null {
  const name = /^([A-Za-z0-9_-]{1,400})\./.exec(session ?? '')?.[1];
  if (name === undefined) return null;
  try {
    const bytes = atob(name.replaceAll('-', '+').replaceAll('_', '/'));
    return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Answers one POST. `body` is the text that was sent, already checked for its size. */
export async function answerMcp(
  request: Request,
  body: string,
  server: McpServer,
): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return problem(400, null, PARSE_ERROR, 'Not valid JSON');
  }
  const message = fieldsOf(parsed);
  const { method, id } = message;
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
    return problem(400, null, INVALID_REQUEST, 'Send one JSON-RPC 2.0 request');
  }
  // A notification wants no answer.
  if (id === undefined) return send(202, null);
  if (typeof id !== 'string' && typeof id !== 'number') {
    return problem(400, null, INVALID_REQUEST, 'The id must be text or a number');
  }
  const params = fieldsOf(message.params);
  const meta = fieldsOf(params._meta);
  const said = meta[`${META}/protocolVersion`];
  const header = request.headers.get('mcp-protocol-version');
  const modern = said !== undefined || header === LATEST;
  const version = modern ? said : header;

  if (modern) {
    const wrong =
      header !== said
        ? 'MCP-Protocol-Version'
        : request.headers.get('mcp-method') !== method
          ? 'Mcp-Method'
          : method === 'tools/call' && headerValue(request.headers.get('mcp-name')) !== params.name
            ? 'Mcp-Name'
            : null;
    if (wrong !== null) {
      return problem(400, id, HEADER_MISMATCH, `The ${wrong} header does not match the request`);
    }
  }
  const named = typeof version === 'string' ? version : '';
  if (version !== null && version !== LATEST && !EARLIER.includes(named)) {
    return problem(400, id, UNSUPPORTED_VERSION, 'This protocol version is not supported', {
      supported: [LATEST, ...EARLIER],
      requested: named.slice(0, 40),
    });
  }

  const serverInfo = { name: 'sam-front-door', title: server.name, version: '1.0.0' };
  const answer = (result: Fields, extra: Record<string, string> = {}) =>
    send(
      200,
      {
        jsonrpc: '2.0',
        id,
        result: modern
          ? { resultType: 'complete', ...result, _meta: { [`${META}/serverInfo`]: serverInfo } }
          : result,
      },
      extra,
    );
  /** What an assistant may keep for a while: the owner can change it any moment, so not long. */
  const fresh = modern ? { ttlMs: 60_000, cacheScope: 'public' } : {};
  const capabilities = { tools: {} };

  switch (method) {
    case 'server/discover':
      if (!modern) break;
      return answer({
        supportedVersions: [LATEST, ...EARLIER],
        capabilities,
        instructions: server.instructions,
        ...fresh,
      });
    case 'initialize': {
      if (modern) break;
      const wanted = String(params.protocolVersion);
      return answer(
        {
          protocolVersion: EARLIER.includes(wanted) ? wanted : EARLIER[0],
          capabilities,
          serverInfo,
          instructions: server.instructions,
        },
        { 'Mcp-Session-Id': sessionFor(assistantName(fieldsOf(params.clientInfo).name)) },
      );
    }
    case 'ping':
      if (modern) break;
      return answer({});
    case 'tools/list':
      return answer({
        tools: server.tools.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.reads, destructiveHint: false, openWorldHint: false },
        })),
        ...fresh,
      });
    case 'tools/call': {
      const tool = server.tools.find((t) => t.name === params.name);
      if (tool === undefined) return problem(200, id, INVALID_PARAMS, 'No such tool');
      const who = modern
        ? fieldsOf(meta[`${META}/clientInfo`]).name
        : nameInSession(request.headers.get('mcp-session-id'));
      const { text, isError } = await tool.run(
        fieldsOf(params.arguments),
        // Without a name of its own, what its program calls itself, up to the version.
        assistantName(who ?? request.headers.get('user-agent')?.split(/[/(\s]/)[0]),
      );
      return answer({ content: [{ type: 'text', text }], isError: isError === true });
    }
  }
  return problem(modern ? 404 : 200, id, METHOD_NOT_FOUND, 'This method does not exist here');
}

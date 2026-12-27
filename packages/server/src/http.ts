import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSamError, SamError, type SamErrorCode } from '@sam/core';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Reads the whole request body, refusing anything larger than `maxBytes`. */
export async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? '0');
  if (declared > maxBytes) throw new HttpError(413, 'Request body is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, 'Request body is too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function parseJsonObject(raw: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    const text = raw.toString('utf8');
    // Nobody types this invisible character, and the database can not search or compare past it.
    value = text.includes('\\u0000')
      ? JSON.parse(text, (_, v: unknown) => (typeof v === 'string' ? v.replaceAll('\0', '') : v))
      : JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Body must be valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

export function sendRaw(
  res: ServerResponse,
  status: number,
  headers: Record<string, string | number>,
  body?: Buffer | string,
): void {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(body);
}

const STATUS_BY_CODE: Partial<Record<SamErrorCode, number>> = {
  VALIDATION: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
};

/** Known errors become clear JSON answers; anything unexpected is a plain 500 with no internals. */
function errorAnswer(error: unknown): {
  status: number;
  body: { error: { code: string; message: string; changed?: unknown } };
} {
  if (error instanceof HttpError) {
    return {
      status: error.status,
      body: { error: { code: 'HTTP_ERROR', message: error.message } },
    };
  }
  if (isSamError(error)) {
    const status = STATUS_BY_CODE[error.code];
    if (status !== undefined) {
      // What somebody else changed meanwhile (see overwrite.ts); other details stay here.
      const changed = error.details?.changed;
      return {
        status,
        body: {
          error: {
            code: error.code,
            message: error.message,
            ...(changed === undefined ? {} : { changed }),
          },
        },
      };
    }
  }
  return { status: 500, body: { error: { code: 'INTERNAL', message: 'Something went wrong' } } };
}

export function sendError(res: ServerResponse, error: unknown): void {
  const { status, body } = errorAnswer(error);
  sendJson(res, status, body);
}

/**
 * Answers in pieces, a line of JSON each: {"progress": ...} while it is being made, then
 * {"result": ...} or {"error": ...}. The status is always 200, so the last line says how it went.
 */
export async function sendInPieces(
  res: ServerResponse,
  run: (progress: (p: unknown) => void) => Promise<unknown>,
): Promise<void> {
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  // So the screen knows at once that the answer has started.
  res.flushHeaders();
  const line = (value: unknown) => {
    if (!res.destroyed) res.write(`${JSON.stringify(value)}\n`);
  };
  try {
    const result = await run((p) => {
      line({ progress: p });
    });
    line({ result: result ?? null });
  } catch (error) {
    const { status, body } = errorAnswer(error);
    line({ ...body, status });
  }
  res.end();
}

export function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}

export { SamError };

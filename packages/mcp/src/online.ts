import { createMcpHandler } from '@modelcontextprotocol/server';
import { createSamMcpServer, type SamMcpOptions } from './server.js';

/**
 * Answers one request of an online AI app (streamable HTTP, without sessions): both the
 * 2026-07-28 protocol and the ones from 2025. Who is asking was checked before.
 */
export async function answerMcpRequest(
  options: SamMcpOptions,
  request: Request,
): Promise<Response> {
  const handler = createMcpHandler(() => createSamMcpServer(options), {
    maxRequestBodySize: 128 * 1024,
    // Nothing is ever announced, so nobody needs to listen.
    maxSubscriptions: 0,
  });
  try {
    const answer = await handler.fetch(request);
    // Read here, before the server that writes it is closed.
    return new Response(
      answer.status === 202 || answer.status === 204 ? null : await answer.text(),
      {
        status: answer.status,
        headers: answer.headers,
      },
    );
  } finally {
    await handler.close();
  }
}

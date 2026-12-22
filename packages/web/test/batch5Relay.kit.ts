import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { relayPublicBaseUrl, relaySetupRequest, saveRelayConnection, type Ctx } from '@sam/core';

type SqlValue = string | number | null | ArrayBuffer;
interface Fetcher {
  fetch: (r: Request, env?: unknown) => Promise<Response>;
}
// Loaded by address: the relay is written for Cloudflare, so its types don't fit the browser's.
const relayModule = new URL('../../relay/src/worker.ts', import.meta.url).href;
const { default: worker, RelaySite } = (await import(relayModule)) as {
  default: Fetcher;
  RelaySite: new (state: unknown) => Fetcher;
};

/** The relay on its own address, connected to this SAM. */
export async function connectRelay(ctx: Ctx): Promise<{ base: string; relay: Server }> {
  const db = new Database(':memory:');
  const sql = {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? Buffer.from(b) : b));
      if (!st.reader) {
        st.run(...args);
        return { toArray: () => [] };
      }
      const rows = (st.all(...args) as Record<string, unknown>[]).map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v]),
        ),
      );
      return { toArray: () => rows };
    },
  };
  const site = new RelaySite({ storage: { sql } });
  const env = {
    ADMIN_TOKEN: 'admin-token-that-is-long-enough-1234567890',
    SITES: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => site.fetch(r) }) },
  };
  let url = '';
  const relay = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await worker.fetch(
        new Request(`${url}${req.url ?? '/'}`, {
          method: req.method ?? 'GET',
          headers: req.headers as Record<string, string>,
          ...(chunks.length === 0 ? {} : { body: new Uint8Array(Buffer.concat(chunks)) }),
        }),
        env,
      );
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(Buffer.from(await r.arrayBuffer()));
    })();
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${String((relay.address() as AddressInfo).port)}`;
  const res = await fetch(`${url}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  return { base: relayPublicBaseUrl(saveRelayConnection(ctx, { url, siteId, pullKey })), relay };
}

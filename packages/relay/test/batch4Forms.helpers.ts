import Database from 'better-sqlite3';
import {
  initWorkspace,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      const args = (bindings as (SqlValue | ArrayBuffer)[]).map((b) =>
        b instanceof ArrayBuffer ? Buffer.from(b) : b,
      );
      if (!st.reader) {
        st.run(...args);
        return { toArray: () => [] };
      }
      const rows = (st.all(...args) as Record<string, string | number | null | Buffer>[]).map((r) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? new Uint8Array(v).buffer : v]),
        ),
      );
      return { toArray: () => rows as Record<string, SqlValue>[] };
    },
  };
}

/** A workspace connected to a relay, with what the relay's database holds in reach. */
export async function connected() {
  const sql = memorySql();
  const site = new RelaySite({ storage: { sql } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => site.fetch(r) }) },
  };
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'GBP',
  });
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const res = await fetchImpl(`${RELAY}/v1/sites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify(relaySetupRequest(ctx)),
  });
  const keys = (await res.json()) as { siteId: string; pullKey: string };
  const base = relayPublicBaseUrl(saveRelayConnection(ctx, { url: RELAY, ...keys }));
  const put = (path: string, body: unknown) =>
    fetchImpl(`${RELAY}/v1/sites/${keys.siteId}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${keys.pullKey}` },
      body: JSON.stringify(body),
    });
  const send = async (
    path: string,
    body: Record<string, string> | FormData,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers,
      body: body instanceof FormData ? body : new URLSearchParams(body),
    });
    return { status: r.status, text: await r.text() };
  };
  const get = async (path: string) => {
    const r = await fetchImpl(`${base}${path}`);
    return { status: r.status, headers: r.headers, text: await r.text() };
  };
  const ws = initWorkspace(tempDir('relay forms'), { name: 'T' });
  return { ctx, ws, sql, fetchImpl, base, put, send, get };
}

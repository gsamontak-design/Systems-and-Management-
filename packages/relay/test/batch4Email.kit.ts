import Database from 'better-sqlite3';
import {
  createContact,
  relayPublicBaseUrl,
  relaySetupRequest,
  saveRelayConnection,
  saveSettings,
} from '@sam/core';
import type { SqlLike, SqlValue } from '../src/store.js';
import worker, { RelaySite, type Env } from '../src/worker.js';
import { makeCtx } from '../../core/test/helpers.js';

const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (!st.reader) {
        st.run(...bindings);
        return { toArray: () => [] };
      }
      const rows = st.all(...bindings) as Record<string, SqlValue>[];
      return { toArray: () => rows };
    },
  };
}

/** A workspace connected to a relay of its own, all in memory. */
export async function connected() {
  const ctx = makeCtx();
  const site = new RelaySite({ storage: { sql: memorySql() } });
  const env: Env = {
    ADMIN_TOKEN: ADMIN,
    SITES: { idFromName: (n) => n, get: () => ({ fetch: (r) => site.fetch(r) }) },
  };
  const business = {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  };
  saveSettings(ctx, business);
  const res = await worker.fetch(
    new Request(`${RELAY}/v1/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    }),
    env,
  );
  const { siteId, pullKey } = (await res.json()) as { siteId: string; pullKey: string };
  const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
  saveSettings(ctx, { ...business, publicBaseUrl: relayPublicBaseUrl(conn) });
  const fetchImpl = ((input: string, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const contact = createContact(ctx, { email: 'ann@mail.example' });
  return { ctx, base: relayPublicBaseUrl(conn), fetchImpl, contact };
}

import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { publicFetch } from '../security/publicFetch.js';
import { getSettings, saveSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { records, systemDns, type Dns } from '../util/dns.js';
import {
  getRelayConnection,
  OWN_ADDRESS_KEY,
  relayPublicBaseUrl,
  type RelayConnection,
} from './relay.js';

/**
 * The business's own web address (go.example.com) in front of its online relay, in place of the
 * relay's. The owner adds the name at Cloudflare; SAM only looks whether it works and then uses
 * it in every link it makes. The relay's own address keeps working, so older links do too.
 */
export interface OwnAddressCheck {
  ok: boolean;
  /** What was looked at, in order, up to the first that isn't right. */
  steps: { ok: boolean; says: string }[];
}

const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** "https://Go.Example.com/" and "go.example.com" are the same name. */
function hostFrom(typed: string): string {
  const host = typed
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '');
  if (!HOST.test(host)) {
    throw new SamError('VALIDATION', 'Type a web address like go.example.com');
  }
  return host;
}

function needRelay(ctx: Ctx): RelayConnection {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('CONFLICT', 'Connect the online relay first');
  return conn;
}

/** Something every version of the relay shows at both addresses. */
const SAMPLE = '/chat.js';

/** Looks whether a name of one's own leads to this relay. Changes nothing. */
export async function checkOwnAddress(
  ctx: Ctx,
  typed: string,
  deps: { dns?: Dns | undefined; fetch?: typeof fetch | undefined } = {},
): Promise<OwnAddressCheck & { host: string }> {
  const host = hostFrom(typed);
  const conn = needRelay(ctx);
  if (host === new URL(conn.url).hostname) {
    throw new SamError('VALIDATION', 'That is the relay’s address already. Type your own.');
  }
  const steps: OwnAddressCheck['steps'] = [];
  const done = (ok: boolean, says: string) => {
    steps.push({ ok, says });
    return { ok, host, steps };
  };
  const dns = deps.dns ?? systemDns();
  const [v4, v6] = await Promise.all([records(dns.resolve4(host)), records(dns.resolve6(host))]);
  if (v4 === null && v6 === null) {
    return done(false, 'The internet’s address book did not answer. Try again in a minute.');
  }
  const found = [...(v4 ?? []), ...(v6 ?? [])];
  if (found.length === 0) {
    return done(
      false,
      `${host} is not in the internet’s address book yet. After you add it at Cloudflare this can take a while.`,
    );
  }
  done(true, `${host} is in the internet’s address book.`);
  const path = `/s/${conn.siteId}${SAMPLE}`;
  const signal = AbortSignal.timeout(20_000);
  const relayRes = await (deps.fetch ?? fetch)(`${conn.url}${path}`, { signal }).catch(() => null);
  if (relayRes?.ok !== true) {
    return done(false, 'Your online relay did not answer, so SAM can’t compare. Try again later.');
  }
  // Nothing secret goes to the new name: it may still belong to something else.
  const ownRes = await publicFetch(
    new URL(`https://${host}${path}`),
    { signal },
    {
      lookup: () => Promise.resolve(found),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    },
  ).catch(() => null);
  if (ownRes === null) {
    return done(
      false,
      `Nothing answers safely (https) at ${host} yet. Cloudflare makes the certificate after you add the name; wait a few minutes.`,
    );
  }
  return !ownRes.ok || (await ownRes.text()) !== (await relayRes.text())
    ? done(false, `Something answers at ${host}, but it is not your online relay.`)
    : done(true, `${host} leads to your online relay.`);
}

/** What the "tracking link address" becomes, when it pointed at the relay until now. */
function follow(ctx: Ctx, from: string, to: string): void {
  const settings = getSettings(ctx);
  if (settings?.publicBaseUrl?.replace(/\/+$/, '') === from) {
    saveSettings(ctx, { publicBaseUrl: to });
  }
}

/** Checks the name and, only if it works, uses it in every link from now on. */
export async function setOwnAddress(
  ctx: Ctx,
  typed: string,
  deps: Parameters<typeof checkOwnAddress>[2] = {},
): Promise<OwnAddressCheck> {
  const { host, ...check } = await checkOwnAddress(ctx, typed, deps);
  if (!check.ok) return check;
  const conn = needRelay(ctx);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(
        OWN_ADDRESS_KEY,
        // Only for this relay: another one would not answer at this name.
        JSON.stringify({ url: `https://${host}`, relay: conn.url, siteId: conn.siteId }),
      );
    follow(ctx, relayPublicBaseUrl(conn), relayPublicBaseUrl(needRelay(ctx)));
    audit(ctx, { action: 'relay.own_address', summary: `Links now use ${host}` });
  })();
  return check;
}

/** Back to the relay's own address in new links. */
export function clearOwnAddress(ctx: Ctx): void {
  const before = getRelayConnection(ctx);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(OWN_ADDRESS_KEY);
    const after = getRelayConnection(ctx);
    if (before !== null && after !== null) {
      follow(ctx, relayPublicBaseUrl(before), relayPublicBaseUrl(after));
    }
    audit(ctx, {
      action: 'relay.own_address',
      summary: 'Links use the online relay’s own address again',
    });
  })();
}

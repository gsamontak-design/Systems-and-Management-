import type { webcrypto } from 'node:crypto';
import { fromBase64Url, toBase64Url } from './crypto.js';
import type { SiteStore } from './store.js';

/**
 * Hands notifications to the services that bring them to phones (Web Push, RFC 8030, with the
 * sender's key of RFC 8292). The words are already encrypted for the phone by the client's app.
 */
const CURVE = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const DAY = 86_400;

/** The only places a notification is ever sent to: those of the browsers' makers. */
const SERVICES =
  /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)+push\.apple\.com|(?:[a-z0-9-]+\.)+notify\.windows\.com)$/;

/** This client's own sender key; made the first time phones are switched on. */
export async function vapidKeys(
  store: SiteStore,
): Promise<{ publicKey: string; privateKey: webcrypto.CryptoKey }> {
  let saved = store.choice('push_key');
  if (saved === null) {
    const pair = await crypto.subtle.generateKey(CURVE, true, ['sign', 'verify']);
    // Another request may have made one meanwhile; the first stays, as phones already use it.
    const made = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey));
    saved = store.choice('push_key') ?? made;
    store.setChoice('push_key', saved);
  }
  const { kty, crv, x, y, d } = JSON.parse(saved) as Record<string, string>;
  const point = [x, y].map((v) => fromBase64Url(v ?? '') ?? new Uint8Array());
  return {
    publicKey: toBase64Url(Uint8Array.from([4, ...point.flatMap((b) => [...b])])),
    privateKey: await crypto.subtle.importKey(
      'jwk',
      { kty, crv, x, y, d } as webcrypto.JsonWebKey,
      CURVE,
      false,
      ['sign'],
    ),
  };
}

/** Sends each item; the answer's status, or 0 where it could not be sent. */
export async function pushAll(
  store: SiteStore,
  items: unknown[],
  contact: string,
  now: Date,
): Promise<number[]> {
  const keys = await vapidKeys(store);
  const text = (v: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(v)));
  return Promise.all(
    items.map(async (item) => {
      const { endpoint, body } = (item ?? {}) as { endpoint?: unknown; body?: unknown };
      const bytes = typeof body === 'string' ? fromBase64Url(body) : null;
      let url: URL;
      try {
        url = new URL(String(endpoint));
      } catch {
        return 0;
      }
      if (bytes === null || url.protocol !== 'https:' || url.port !== '') return 0;
      if (!SERVICES.test(url.hostname) || bytes.length > 4096) return 0;
      const claim = `${text({ typ: 'JWT', alg: 'ES256' })}.${text({
        aud: url.origin,
        exp: Math.floor(now.getTime() / 1000) + DAY / 2,
        sub: contact,
      })}`;
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        new TextEncoder().encode(claim),
      );
      try {
        const res = await fetch(url.href, {
          method: 'POST',
          headers: {
            TTL: String(DAY),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            Authorization: `vapid t=${claim}.${toBase64Url(new Uint8Array(signature))}, k=${keys.publicKey}`,
          },
          body: bytes,
          redirect: 'manual',
        });
        await res.body?.cancel();
        return res.status;
      } catch {
        return 0;
      }
    }),
  );
}

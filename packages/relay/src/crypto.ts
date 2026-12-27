/**
 * Small crypto helpers built only on Web Crypto, so the same code runs in Cloudflare Workers
 * and in Node. The relay never keeps anything it could read about a person: tracking codes
 * are signed by the client's app, and form entries are sealed to the client's public key.
 */
import type { webcrypto } from 'node:crypto';

// Type names only (erased at build); at run time these are the Workers' own Web Crypto types.
type CryptoKey = webcrypto.CryptoKey;

const enc = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Returns null for anything that isn't valid base64url. */
export function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export async function hmacSha256Hex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A sealed box: only the holder of the matching private key can open it. */
export interface Sealed {
  v: 1;
  /** The sender's one-time public key. */
  epk: { x: string; y: string };
  iv: string;
  ct: string;
}

export const SEAL_INFO = 'sam-relay-seal-v1';

/** Derives the AES key both sides share (ECDH P-256, then HKDF-SHA-256). */
export async function sealKey(privateKey: CryptoKey, publicKey: CryptoKey): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: publicKey },
    privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(SEAL_INFO) },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function importSealPublicKey(jwk: { x: string; y: string }): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
}

/** Encrypts text so only the client's app (holding the private key) can read it. */
export async function seal(
  recipient: { x: string; y: string },
  plaintext: string,
): Promise<Sealed> {
  const recipientKey = await importSealPublicKey(recipient);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const key = await sealKey(eph.privateKey, recipientKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  const epk = await crypto.subtle.exportKey('jwk', eph.publicKey);
  return {
    v: 1,
    epk: { x: epk.x ?? '', y: epk.y ?? '' },
    iv: toBase64Url(iv),
    ct: toBase64Url(new Uint8Array(ct)),
  };
}

/** The key that a link's secret opens its contents with. */
async function tokenKey(token: string, info: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(token), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

/** Must match FILE_LINK_INFO in packages/core/src/crm/fileLinks.ts. */
export const FILE_LINK_INFO = 'sam-file-v1';

/** Opens a shared file (the twin of sealFile in core/crm/fileLinks.ts); null if it doesn't fit. */
export async function openFile(
  token: string,
  sealed: Uint8Array<ArrayBuffer>,
): Promise<{ name: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  try {
    const key = await tokenKey(token, FILE_LINK_INFO);
    const iv = sealed.subarray(0, 12);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed.subarray(12)),
    );
    const end = plain.indexOf(10); // The name is the first line, as JSON.
    const { name } = JSON.parse(new TextDecoder().decode(plain.subarray(0, end))) as {
      name: string;
    };
    return { name, bytes: plain.subarray(end + 1) };
  } catch {
    return null;
  }
}

export const PORTAL_INFO = 'sam-portal-v1';
/** Must match QUOTE_INFO in packages/core/src/revenue/quotePages.ts. */
export const QUOTE_INFO = 'sam-quote-v1';

/** Must match packages/core/src/revenue/documentPages.ts. */
export const CHECK_INFO = 'sam-check-v1';
export const PAY_INFO = 'sam-pay-v1';
/** Must match HELPER_INFO in packages/core/src/service/jobHelpers.ts. */
export const HELPER_INFO = 'sam-helper-v1';

/** Opens a customer portal page with the secret from its link; null if it doesn't fit. */
export async function openPortal(
  token: string,
  box: { iv: string; ct: string },
  info = PORTAL_INFO,
): Promise<string | null> {
  const iv = fromBase64Url(box.iv);
  const ct = fromBase64Url(box.ct);
  if (iv === null || ct === null || iv.length !== 12) return null;
  const key = await tokenKey(token, info);
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

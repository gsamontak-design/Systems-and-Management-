import { webcrypto } from 'node:crypto';
import {
  choosePhonePin,
  finishPairing,
  listPhones,
  openPhoneMessage,
  pairingState,
  startPairing,
  unlockPhone,
  type PhoneMessage,
  type User,
} from '../src/index.js';
import type { TestCtx } from './helpers.js';

/** A pretend phone, built on Web Crypto like the real page, not on SAM's own sealing. */
const { subtle } = webcrypto;
const enc = new TextEncoder();
type Key = webcrypto.CryptoKey;

const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString('base64url');
export const aesKey = (raw: Uint8Array) =>
  subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);

export async function hkdf(secret: Uint8Array, info: string, bytes: number): Promise<Uint8Array> {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) },
      base,
      bytes * 8,
    ),
  );
}
export async function sealWith(key: Key, label: string, value: unknown): Promise<string> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(label) },
    key,
    enc.encode(JSON.stringify(value)),
  );
  return b64(Buffer.concat([iv, Buffer.from(ct)]));
}
export async function openWith(key: Key, label: string, box: string): Promise<unknown> {
  const bytes = Buffer.from(box, 'base64url');
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: enc.encode(label) },
    key,
    bytes.subarray(12),
  );
  return JSON.parse(Buffer.from(plain).toString('utf8')) as unknown;
}

/** What the phone does with the code: `ask` carries its box to SAM and brings the answer. */
export async function pairWith(
  code: string,
  ask: (to: string, box: string) => string | Promise<string>,
  name = 'Ann’s iPhone',
): Promise<{ channel: string; key: Key; raw: Uint8Array }> {
  const out = await hkdf(enc.encode(code.replace(/-/g, '')), 'sam-phone-pair-v1', 48);
  const pairKey = await aesKey(out.slice(16));
  const mine = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const { x, y } = await subtle.exportKey('jwk', mine.publicKey);
  const box = await sealWith(pairKey, 'pair:up', { key: { x, y }, name });
  const answer = (await openWith(
    pairKey,
    'pair:down',
    await ask(`pair-${Buffer.from(out.slice(0, 16)).toString('hex')}`, box),
  )) as { key: { x: string; y: string }; channel: string };
  const theirs = await subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', ...answer.key },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const shared = await subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256);
  const raw = await hkdf(new Uint8Array(shared), 'sam-phone-v1', 32);
  return { channel: answer.channel, raw, key: await aesKey(raw) };
}

/** Pairs a phone straight with core. Its messages are sealed ahead, so tests read in order. */
export async function pairPhone(
  ctx: TestCtx,
  user: User,
  o: { pin?: string | null; wait?: number; before?: () => void } = {},
) {
  const started = startPairing(ctx, user);
  ctx.advance(o.wait ?? 0);
  o.before?.();
  let hello = { to: '', box: '' };
  const { channel, raw } = await pairWith(started.code, (to, box) => {
    hello = { to, box };
    return finishPairing(ctx, to, box);
  });
  const id = listPhones(ctx, user).find((p) => p.userId === user.id)?.id ?? '';
  // Node's own cipher, as the tests need an answer at once; the page's way is used in pairWith.
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const seal = (value: unknown): string => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', raw, iv);
    c.setAAD(Buffer.from(`up:${channel}`));
    return Buffer.concat([
      iv,
      c.update(JSON.stringify(value), 'utf8'),
      c.final(),
      c.getAuthTag(),
    ]).toString('base64url');
  };
  const open = (box: string): PhoneMessage => openPhoneMessage(ctx, channel, box);
  let n = 0;
  const phone = {
    id,
    channel,
    code: started.code,
    seal,
    open,
    pairAgain: () => finishPairing(ctx, hello.to, hello.box),
    state: () => pairingState(ctx, user, started.id),
    send: (op: string, args: Record<string, unknown> = {}) => open(seal({ n: ++n, op, args })),
    choosePin: (pin: string) => {
      choosePhonePin(ctx, id, pin);
    },
    unlock: (pin: string) => unlockPhone(ctx, id, pin),
  };
  if (o.pin !== null) phone.choosePin(o.pin ?? '480913');
  return phone;
}

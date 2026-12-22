import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { PushTarget } from './phones.js';

/**
 * Encrypts a notification for one browser (RFC 8291, aes128gcm), so neither the relay that
 * sends it nor the phone maker that delivers it can read it.
 */
export function encryptPush(
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  text: string,
  own: { salt: Buffer; keys: ReturnType<typeof newKeys> } = {
    salt: randomBytes(16),
    keys: newKeys(),
  },
): Buffer {
  const theirs = Buffer.from(target.p256dh, 'base64url');
  const jwk = own.keys.publicKey.export({ format: 'jwk' });
  const mine = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x ?? '', 'base64url'),
    Buffer.from(jwk.y ?? '', 'base64url'),
  ]);
  const shared = diffieHellman({
    privateKey: own.keys.privateKey,
    publicKey: createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: theirs.subarray(1, 33).toString('base64url'),
        y: theirs.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    }),
  });
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), theirs, mine]);
  const secret = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(target.auth, 'base64url'), info, 32),
  );
  const part = (name: string, bytes: number) =>
    Buffer.from(hkdfSync('sha256', secret, own.salt, `Content-Encoding: ${name}\0`, bytes));
  const cipher = createCipheriv('aes-128-gcm', part('aes128gcm', 16), part('nonce', 12));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([
    own.salt,
    size,
    Buffer.from([mine.length]),
    mine,
    cipher.update(text, 'utf8'),
    cipher.update(Buffer.from([2])), // The last (and only) record.
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

const newKeys = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });

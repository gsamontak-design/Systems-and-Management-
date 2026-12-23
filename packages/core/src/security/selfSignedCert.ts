import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { isIPv4 } from 'node:net';
import type { Ctx } from '../crm/context.js';
import { readSecret, saveSecret } from './secretBox.js';

/**
 * A certificate for this computer on its own network, so what other computers there send is
 * encrypted. No company vouches for it: people compare its fingerprint once, on both screens.
 * It can't sign for any other name, so trusting it gives nobody power over other websites.
 */
export interface Certificate {
  key: string;
  cert: string;
}

/** One DER element: its tag, length and contents. */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));
const yes = der(0x01, Buffer.from([0xff]));
/** "261203120000Z": two digits for the year, as certificates write it until 2049. */
const time = (d: Date) =>
  der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));

const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));

/** Makes a certificate for these names and IPv4 addresses; it lasts `days`. */
export function selfSignedCertificate(names: string[], now: Date, days = 800): Certificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = randomBytes(16);
  serial[0] = 0x40 | ((serial[0] ?? 0) & 0x3f); // Positive, and never starting with a zero byte.
  const name = seq(der(0x31, seq(oid('550403'), der(0x0c, Buffer.from('SAM on this network')))));
  const extension = (id: string, value: Buffer, critical = false) =>
    seq(oid(id), ...(critical ? [yes] : []), der(0x04, value));
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ECDSA_SHA256,
    name,
    seq(
      time(new Date(now.getTime() - 86_400_000)),
      time(new Date(now.getTime() + days * 86_400_000)),
    ),
    name,
    publicKey.export({ format: 'der', type: 'spki' }),
    der(
      0xa3,
      seq(
        // Not an authority: it vouches for itself and nothing else.
        extension('551d13', seq(), true),
        extension('551d0f', der(0x03, Buffer.from([7, 0x80])), true),
        extension('551d25', seq(oid('2b06010505070301'))),
        extension(
          '551d11',
          seq(
            ...names.map((n) =>
              isIPv4(n)
                ? der(0x87, Buffer.from(n.split('.').map(Number)))
                : der(0x82, Buffer.from(n, 'ascii')),
            ),
          ),
        ),
      ),
    ),
  );
  const signature = sign('sha256', body, privateKey);
  const cert = seq(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));
  return {
    key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${(cert.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

const SAVED = 'network_certificate';

/** This computer's certificate, made on first use and again when its name changed or it ends. */
export function networkCertificate(ctx: Ctx, name: string, address: string): Certificate {
  const saved = readSecret(ctx, SAVED);
  if (saved !== null) {
    const kept = JSON.parse(saved) as Certificate;
    const x = new X509Certificate(kept.cert);
    // A new address alone keeps the certificate people already compared: the name still fits.
    if (
      x.checkHost(name) !== undefined &&
      Date.parse(x.validTo) - ctx.now().getTime() > 7 * 86_400_000
    ) {
      return kept;
    }
  }
  const made = selfSignedCertificate([name, address], ctx.now());
  saveSecret(ctx, SAVED, JSON.stringify(made));
  return made;
}

/** The fingerprint as browsers show it (SHA-256), in groups people can compare. */
export function certificateFingerprint(cert: string): string {
  const raw = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
  return (raw.toUpperCase().match(/.{4}/g) ?? []).join(' ');
}

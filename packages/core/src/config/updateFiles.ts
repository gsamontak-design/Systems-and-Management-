import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { SamError } from '../errors.js';

/**
 * The small signed description that goes with every new version of SAM. The exact text that was
 * signed travels inside it, so nothing is believed, or even read, before the signature fits.
 */
const updateSchema = z
  .object({
    version: z.string().regex(/^\d{4}\.\d{1,2}\.\d{1,2}$/),
    /** The minute it was made, 202612241530: a later one is always a newer SAM. */
    build: z.string().regex(/^\d{12}$/),
    arch: z.enum(['arm64', 'x86_64']),
    minMacOS: z.string().regex(/^\d+(\.\d+){0,2}$/),
    /** Only a name: it is always looked for beside the description, never at another address. */
    file: z.string().regex(/^SAM-[A-Za-z0-9._-]{1,80}\.zip$/),
    bytes: z.number().int().positive().max(4_000_000_000),
    unpackedBytes: z.number().int().positive().max(20_000_000_000),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    news: z.array(z.string().max(500)).max(50),
  })
  .strict();
export type SamUpdate = z.output<typeof updateSchema>;

const envelope = z.object({ update: z.string().max(60_000), signature: z.string().max(200) });

/** So a signature made for something else never counts as one for an update. */
const signed = (text: string) => Buffer.from(`SAM update 1\n${text}`);

/** Makes the description (scripts/release-mac.ts); `privateKey` is a PEM text. */
export function signUpdate(update: SamUpdate, privateKey: string): string {
  const text = JSON.stringify(updateSchema.parse(update));
  const signature = sign(null, signed(text), createPrivateKey(privateKey)).toString('base64');
  return `${JSON.stringify({ update: text, signature }, null, 2)}\n`;
}

/** Reads a description, or refuses it. `publicKey` is what packaging/update-key.pub holds. */
export function readUpdate(description: string, publicKey: string): SamUpdate {
  try {
    const { update, signature } = envelope.parse(JSON.parse(description));
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    if (verify(null, signed(update), key, Buffer.from(signature, 'base64'))) {
      return updateSchema.parse(JSON.parse(update));
    }
  } catch {
    // Said below: whatever is wrong with it, it is not a description SAM can trust.
  }
  throw new SamError(
    'VALIDATION',
    'This does not come from SAM’s maker, or it was changed on the way. Nothing was installed.',
  );
}

const atLeast = (have: string, need: string): boolean => {
  const [a, b] = [have, need].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i += 1) {
    const d = (a?.[i] ?? 0) - (b?.[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
};

/** Why this update is not for this Mac and this SAM, or null when it is. */
export function whyNotThisUpdate(
  update: SamUpdate,
  here: { build: string; arch: string; macOS: string },
): string | null {
  if (update.build <= here.build) {
    return `That is SAM ${update.version}, which is not newer than the one you have.`;
  }
  if (update.arch !== here.arch) {
    return update.arch === 'arm64'
      ? 'That one is for Macs with an Apple chip. This Mac has an Intel chip.'
      : 'That one is for Macs with an Intel chip. This Mac has an Apple chip.';
  }
  if (!atLeast(here.macOS, update.minMacOS)) {
    return `SAM ${update.version} needs macOS ${update.minMacOS} or newer. This Mac has ${here.macOS}.`;
  }
  return null;
}

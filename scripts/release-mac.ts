/**
 * After `npm run package:mac`: makes the two files an installed SAM updates itself from, next to
 * SAM.dmg. `npm run release:mac` does both. Nothing is sent anywhere.
 *   node scripts/release-mac.ts [folder]   the zip and its signed description
 *   node scripts/release-mac.ts key        makes the signing key, once
 * The private key stays outside the repository: in ~/.sam-release/update-key.pem, or where
 * SAM_UPDATE_KEY says. See docs/releasing.md.
 */
/* eslint-disable no-console -- a command-line tool */
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signUpdate } from '@sam/core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const publicPart = (pem: string) =>
  createPublicKey(createPrivateKey(pem)).export({ format: 'der', type: 'spki' }).toString('base64');

/** Makes the key once, and writes its public half into the repository. Never replaces a key. */
export function makeKey(keyFile: string, publicFile: string, repo = root): void {
  if (resolve(keyFile).startsWith(resolve(repo) + sep)) {
    throw new Error('The private key must be kept outside the repository.');
  }
  const known = readFileSync(publicFile, 'utf8').trim();
  if (!existsSync(keyFile)) {
    if (known !== '') {
      throw new Error(
        `The private key is not at ${keyFile}, but SAMs that are out there already trust its public half. Put your copy of the key back there. A new key would not be accepted by them.`,
      );
    }
    const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    writeFileSync(keyFile, pem, { mode: 0o600, flag: 'wx' });
  }
  const mine = publicPart(readFileSync(keyFile, 'utf8'));
  if (known !== '' && known !== mine) {
    throw new Error(`The key at ${keyFile} is not the one that belongs to ${publicFile}.`);
  }
  if (known === '') writeFileSync(publicFile, `${mine}\n`);
}

/** Makes SAM-<version>-<kind>.zip and SAM-<kind>.json in `out`, from the SAM.app there. */
export async function makeRelease(
  out: string,
  keyFile: string,
  run = (program: string, args: string[]) => execFileSync(program, args, { encoding: 'utf8' }),
): Promise<{ zip: string; description: string }> {
  const app = join(out, 'SAM.app');
  const release = JSON.parse(
    readFileSync(join(app, 'Contents/Resources/app/release.json'), 'utf8'),
  ) as {
    version: string;
    build: string;
    arch: 'arm64' | 'x86_64';
    publicKey: string;
    news: string[];
  };
  if (!existsSync(keyFile)) {
    throw new Error(
      'There is no signing key yet: run npm run release:key first, then package again.',
    );
  }
  const pem = readFileSync(keyFile, 'utf8');
  if (release.publicKey !== publicPart(pem)) {
    throw new Error(
      'This SAM.app does not hold the public half of your key, so it could never update itself again. Run npm run release:key, then npm run release:mac.',
    );
  }
  const minMacOS = run('/usr/bin/plutil', [
    ...['-extract', 'LSMinimumSystemVersion', 'raw', '-o', '-'],
    join(app, 'Contents/Info.plist'),
  ]).trim();
  const zip = join(out, `SAM-${release.version}-${release.arch}.zip`);
  rmSync(zip, { force: true });
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(zip)) hash.update(chunk as Buffer);
  const description = join(out, `SAM-${release.arch}.json`);
  writeFileSync(
    description,
    signUpdate(
      {
        version: release.version,
        build: release.build,
        arch: release.arch,
        minMacOS,
        file: basename(zip),
        bytes: statSync(zip).size,
        unpackedBytes: Number(run('/usr/bin/du', ['-sk', app]).split(/\s/)[0]) * 1024,
        sha256: hash.digest('hex'),
        news: release.news,
      },
      pem,
    ),
  );
  return { zip, description };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const keyFile = process.env.SAM_UPDATE_KEY ?? join(homedir(), '.sam-release', 'update-key.pem');
  try {
    if (process.argv[2] === 'key') {
      const had = existsSync(keyFile);
      makeKey(keyFile, join(root, 'packaging/update-key.pub'));
      console.log(
        had
          ? `Your key at ${keyFile} fits packaging/update-key.pub.`
          : `Made your signing key: ${keyFile}

KEEP A COPY of that file somewhere safe that is not this Mac, such as a USB stick in a drawer.
  - Lose it, and no SAM out there can be updated any more: everyone must install by hand.
  - Whoever has it can make updates that every SAM trusts. Never send it, never put it in git.
Its public half is in packaging/update-key.pub. That one is not secret: commit it.`,
      );
    } else {
      const { zip, description } = await makeRelease(
        resolve(process.argv[2] ?? join(root, 'dist-mac')),
        keyFile,
      );
      console.log(
        `Made ${zip}\nand  ${description}\nGive both to people, or put both in one place on the internet.`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

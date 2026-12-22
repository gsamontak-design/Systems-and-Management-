import { execFile } from 'node:child_process';

/**
 * Whether the disk SAM's data sits on is encrypted, for when the Mac is lost or stolen. SAM
 * only looks (`fdesetup status`, part of macOS); turning FileVault on is done by the owner.
 */
export interface DiskEncryption {
  /** "external": the data is on another disk, which FileVault does not cover. */
  state: 'on' | 'starting' | 'off' | 'external' | 'unknown';
  /** The other disk's name, when state is "external". */
  disk: string | null;
}

export type ReadFileVault = () => Promise<string>;

export const readFileVault: ReadFileVault = () =>
  new Promise((resolve) => {
    execFile('/usr/bin/fdesetup', ['status'], { timeout: 10_000 }, (error, stdout) => {
      resolve(error === null ? stdout : '');
    });
  });

export async function diskEncryption(folder: string, read: ReadFileVault): Promise<DiskEncryption> {
  const external = /^\/Volumes\/([^/]+)/.exec(folder)?.[1];
  if (external !== undefined) return { state: 'external', disk: external.trim() };
  const said = await read();
  const state = /in progress/i.test(said)
    ? /decryption/i.test(said)
      ? 'off'
      : 'starting'
    : /FileVault is On/i.test(said)
      ? 'on'
      : /FileVault is Off/i.test(said)
        ? 'off'
        : 'unknown';
  return { state, disk: null };
}

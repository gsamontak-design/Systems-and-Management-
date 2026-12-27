import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { escapeHtml, readMeta, writeMeta, SamError, type Ctx } from '@sam/core';

/**
 * Two switches for SAM.app: open when the Mac starts, and stay awake while it is plugged in.
 * Opening is a small file in the person's own LaunchAgents folder; staying awake is macOS's own
 * `caffeinate -s`, which works only on power and ends with SAM.
 */
export interface StaysOn {
  /** Null: not running as SAM.app, so there is nothing to open. */
  login: boolean | null;
  awake: boolean;
  /** False on another system than macOS. */
  mac: boolean;
}

const KEY = 'stay_awake';
const NAME = 'app.sam.desktop.login';

export interface StaysOnParts {
  app: string | null;
  mac: boolean;
  home?: string;
  start?: () => ChildProcess;
}

export function createStaysOn(ctx: Ctx, parts: StaysOnParts) {
  const folder = join(parts.home ?? homedir(), 'Library', 'LaunchAgents');
  const file = join(folder, `${NAME}.plist`);
  let running: ChildProcess | null = null;
  const start =
    parts.start ??
    (() => spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' }));
  const awake = () => readMeta(ctx, KEY) === true;
  const apply = () => {
    if (!parts.mac) return;
    if (awake() && running === null) {
      running = start();
      running.on('error', () => (running = null));
    } else if (!awake()) {
      running?.kill();
      running = null;
    }
  };
  const status = async (): Promise<StaysOn> => ({
    login:
      parts.app === null
        ? null
        : (await readFile(file, 'utf8').catch(() => '')).includes(escapeHtml(parts.app)),
    awake: awake(),
    mac: parts.mac,
  });
  apply();
  return {
    status,
    setAwake: async (on: boolean) => {
      writeMeta(ctx, KEY, on);
      apply();
      return status();
    },
    setLogin: async (on: boolean) => {
      if (parts.app === null) throw new SamError('CONFLICT', 'This works in the SAM app on a Mac');
      if (on) {
        await mkdir(folder, { recursive: true });
        await writeFile(
          file,
          `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${NAME}</string>
<key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-g</string><string>${escapeHtml(parts.app)}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
`,
        );
      } else {
        await rm(file, { force: true });
      }
      return status();
    },
    stop: () => {
      running?.kill();
      running = null;
    },
  };
}
export type StaysOnSwitches = ReturnType<typeof createStaysOn>;

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Around } from '@sam/core';

/**
 * Whether the Mac is free for night work: on power, and nobody used SAM or the computer for a
 * while. macOS's own `pmset` and `ioreg` say so; on another system only SAM's own screens count.
 */
const QUIET_MS = 10 * 60_000;

export interface NightWatch {
  /** Somebody typed or clicked in SAM just now. */
  someoneWorks: () => void;
  around: () => Promise<Around>;
}

const run = promisify(execFile);

export function createNightWatch(
  options: {
    /** Ends an answer for the night that is being written. */
    stepAside?: () => void;
    mac?: boolean;
    ask?: (file: string, args: string[]) => Promise<string>;
    now?: () => number;
  } = {},
): NightWatch {
  const now = options.now ?? Date.now;
  const mac = options.mac ?? process.platform === 'darwin';
  const ask =
    options.ask ??
    (async (file, args) => (await run(file, args, { timeout: 5000, maxBuffer: 8e6 })).stdout);
  // After a start, somebody is probably there.
  let last = now();
  return {
    someoneWorks: () => {
      last = now();
      options.stepAside?.();
    },
    around: async () => {
      if (now() - last < QUIET_MS) return { power: true, quiet: false };
      if (!mac) return { power: true, quiet: true };
      const power = await ask('/usr/bin/pmset', ['-g', 'batt']).catch(() => '');
      const input = await ask('/usr/sbin/ioreg', ['-c', 'IOHIDSystem']).catch(() => '');
      // Nanoseconds since the last key or movement. Not known: take it that somebody is there.
      const idle = Number(/"HIDIdleTime" = (\d+)/.exec(input)?.[1] ?? 0) / 1e6;
      const quiet = idle >= QUIET_MS;
      if (!quiet) options.stepAside?.();
      return { power: power.includes('AC Power'), quiet };
    },
  };
}

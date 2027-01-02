import { statfs } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { GRANITE_MODELS, recommendedModel } from './setup.js';

/** What this computer can do with SAM's AI, in plain words, before anything is downloaded. */
export interface ComputerFacts {
  memoryBytes: number;
  /** Free on the drive the AI is kept on; null when it could not be read. */
  freeBytes: number | null;
  platform: string;
  arch: string;
}
export interface ComputerCheck {
  /** The AI can work on this computer. */
  able: boolean;
  summary: string;
  parts: { label: string; value: string; ok: boolean }[];
}

/** The model (5.3 GB) and the spare room its download keeps free. */
const NEEDS_FREE = 6.4 * 1024 ** 3;
const gb = (n: number) => `${String(Math.round(n / 1024 ** 3))} GB`;

/** "Apple M4, 16 GB": what a measured speed belongs to. */
export const computerName = () => `${cpus()[0]?.model.trim() ?? 'Unknown chip'}, ${gb(totalmem())}`;

export function judgeComputer(f: ComputerFacts, downloaded: boolean): ComputerCheck {
  const memory = recommendedModel(f.memoryBytes) === GRANITE_MODELS.standard;
  const room = downloaded || f.freeBytes === null || f.freeBytes >= NEEDS_FREE;
  const apple = f.platform === 'darwin' && f.arch === 'arm64';
  return {
    able: memory && room,
    summary: !memory
      ? 'This computer has too little memory for the AI. Everything else in SAM works. An AI on another computer of yours can answer instead.'
      : !room
        ? 'This computer can run the AI once there is more free room on the drive.'
        : apple
          ? 'This computer can run the AI.'
          : 'This computer has enough memory for the AI. Without an Apple chip, answers can take much longer.',
    parts: [
      { label: 'Memory', value: `${gb(f.memoryBytes)} (needs 16 GB)`, ok: memory },
      {
        label: 'Free room',
        value: downloaded
          ? 'The AI is already here'
          : f.freeBytes === null
            ? 'Could not be read'
            : `${gb(f.freeBytes)} (needs 7 GB)`,
        ok: room,
      },
      {
        label: 'Chip',
        value: apple ? 'Apple chip' : f.arch === 'arm64' ? 'ARM' : 'Not an Apple chip',
        ok: apple,
      },
    ],
  };
}

export async function computerFacts(dir: string | null): Promise<ComputerFacts> {
  const disk = dir === null ? null : await statfs(dir).catch(() => null);
  return {
    memoryBytes: totalmem(),
    freeBytes: disk === null ? null : disk.bavail * disk.bsize,
    platform: process.platform,
    arch: process.arch,
  };
}

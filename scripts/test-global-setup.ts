import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Test scratch data lives inside the repo (on Sam's SSD), never in the system temp folder.
 * Each run has its own folder, so test runs at the same time don't delete each other's files.
 */
export default function setup(): () => void {
  const base = join(import.meta.dirname, '..', '.test-data');
  const dir = join(base, String(process.pid));
  mkdirSync(dir, { recursive: true });
  // What a run that was stopped halfway left behind.
  for (const name of readdirSync(base)) {
    if (!isRunning(Number(name))) rmSync(join(base, name), { recursive: true, force: true });
  }
  process.env.SAM_TEST_DATA_DIR = dir;
  return () => {
    rmSync(dir, { recursive: true, force: true });
  };
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Test scratch data lives inside the repo (on Sam's SSD), never in the system temp folder.
 */
export default function setup(): () => void {
  const dir = join(import.meta.dirname, '..', '.test-data');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  process.env.SAM_TEST_DATA_DIR = dir;
  return () => {
    rmSync(dir, { recursive: true, force: true });
  };
}

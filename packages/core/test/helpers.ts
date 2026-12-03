import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A fresh scratch folder under the repo's .test-data folder. The name deliberately contains
 * spaces and ends with a space, like Sam's SSD volume ("Samsung 990 1TB "), so path quoting
 * bugs show up in tests.
 */
export function tempDir(label = 'case'): string {
  const base = process.env.SAM_TEST_DATA_DIR;
  if (base === undefined) {
    throw new Error('SAM_TEST_DATA_DIR is not set; run tests through vitest');
  }
  return mkdtempSync(join(base, `${label} with spaces `));
}

import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

/**
 * Real-browser checks (the website chat bubble). They need Chromium and Playwright, so they
 * are not part of `npm run check`: run `npm run test:browser` where Playwright is installed.
 */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['packages/*/test/**/*.browser.ts'],
    testTimeout: 60_000,
  },
});

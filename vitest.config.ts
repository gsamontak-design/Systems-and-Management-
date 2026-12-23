import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@sam/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@sam/mcp': fileURLToPath(new URL('./packages/mcp/src/index.ts', import.meta.url)),
      '@sam/channels': fileURLToPath(new URL('./packages/channels/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['./scripts/test-global-setup.ts'],
    setupFiles: ['./scripts/test-no-network.ts'],
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['packages/*/src/index.ts', 'packages/*/src/main.ts'],
      thresholds: { lines: 95, functions: 95, branches: 90, statements: 95 },
    },
  },
});

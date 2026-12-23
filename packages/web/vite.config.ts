import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { translatable } from './languages/plugin.js';

// `npm run dev -w @sam/web` talks to a running `sam-app` on port 4100.
export default defineConfig({
  plugins: [translatable(), react()],
  // One file is fine: it loads from this computer, never over the internet.
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 2000 },
  server: { proxy: { '/api': 'http://127.0.0.1:4100' } },
});

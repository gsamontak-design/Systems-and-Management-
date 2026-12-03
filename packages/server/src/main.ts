#!/usr/bin/env node
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSamError } from '@sam/core';
import { parseAppArgs, startApp } from './app.js';

try {
  const options = parseAppArgs(process.argv.slice(2), process.env, homedir(), process.platform);
  const webDir =
    process.env.SAM_WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  // If another program already uses the port, take one of the next ten.
  const app = await startApp({ ...options, webDir, portTries: 10 });
  process.stdout.write(`SAM is open at ${app.url}\n`);
  const stop = () => {
    void app.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  process.stderr.write(`${isSamError(error) ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

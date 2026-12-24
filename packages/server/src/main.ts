#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSamError, keyStoreHere } from '@sam/core';
import { parseAppArgs, startApp } from './app.js';
import { readFileVault } from './diskEncryption.js';
import { macUpdateParts, sayStarted } from './updates.js';

try {
  const options = parseAppArgs(process.argv.slice(2), process.env, homedir(), process.platform);
  const webDir =
    process.env.SAM_WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  // SAM.app carries its own AI engine next to the server (Resources/ai); without it (or with
  // SAM_AI_ENGINE=ollama) the AI is reached through Ollama.
  const serverPath =
    process.env.SAM_AI_SERVER ?? fileURLToPath(new URL('../ai/llama-server', import.meta.url));
  const localAi =
    process.env.SAM_AI_ENGINE !== 'ollama' && existsSync(serverPath)
      ? {
          serverPath,
          ...(process.env.SAM_AI_DIR === undefined ? {} : { dir: process.env.SAM_AI_DIR }),
        }
      : undefined;
  // Beside the engine: the program that writes down recordings, on macOS 26 and newer.
  const speechHelper =
    process.env.SAM_SPEECH ?? fileURLToPath(new URL('../SamSpeech', import.meta.url));
  // If another program already uses the port, take one of the next ten.
  // The connector for Claude and Codex: beside this file in SAM.app, else where it is built.
  const bundled = fileURLToPath(new URL('./mcp.mjs', import.meta.url));
  const aiApp = {
    node: process.execPath,
    script: existsSync(bundled)
      ? bundled
      : fileURLToPath(new URL('../../mcp/dist/main.js', import.meta.url)),
  };
  const keyStore = keyStoreHere(process.env, process.platform);
  // In SAM.app this file is in Contents/Resources/app.
  const updates = await macUpdateParts(fileURLToPath(new URL('..', import.meta.url)));
  const app = await startApp({
    ...options,
    webDir,
    portTries: 10,
    aiApp,
    updates,
    onLocked: (url) => {
      process.stdout.write(`SAM is open at ${url}\n`);
      void sayStarted(updates.app);
    },
    relayFile: fileURLToPath(new URL('./sam-relay.js', import.meta.url)),
    ...(localAi === undefined ? {} : { localAi }),
    ...(existsSync(speechHelper) ? { speechHelper } : {}),
    ...(keyStore === undefined ? {} : { keyStore }),
    ...(process.platform === 'darwin' ? { fileVault: readFileVault } : {}),
  });
  process.stdout.write(`SAM is open at ${app.url}\n`);
  void sayStarted(updates.app);
  const stop = () => {
    void app.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  process.stderr.write(`${isSamError(error) ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

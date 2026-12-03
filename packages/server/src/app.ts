import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  builtInActions,
  createCtx,
  createOllamaModel,
  initWorkspace,
  openWorkspaceDatabase,
  resolveWorkspaceRoot,
  SamError,
  tick,
  type ActionRegistry,
  type ChatModel,
} from '@sam/core';
import { createSamServer } from './server.js';

/**
 * `sam-app`: opens (or creates) the business's workspace and serves SAM's screens on this
 * computer only.
 *   sam-app [--workspace <folder>] [--port 4100] [--model granite4.2:8b | none]
 */
export interface AppCliOptions {
  workspace: string;
  port: number;
  /** The local AI model, or null for none. */
  model: string | null;
}

const USAGE = 'Usage: sam-app [--workspace <folder>] [--port 4100] [--model granite4.2:8b|none]';

export function parseAppArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): AppCliOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] ?? '';
    const value = argv[i + 1];
    if (!['--workspace', '--port', '--model'].includes(flag) || value === undefined) {
      throw new SamError('VALIDATION', `Unknown or empty option ${flag}. ${USAGE}`);
    }
    values.set(flag, value);
  }
  const port = Number(values.get('--port') ?? env.SAM_PORT ?? '4100');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new SamError('VALIDATION', `--port must be a number from 1 to 65535. ${USAGE}`);
  }
  const model = values.get('--model') ?? env.SAM_MODEL ?? 'granite4.2:8b';
  return {
    workspace: values.get('--workspace') ?? resolveWorkspaceRoot(env, home, platform),
    port,
    model: model === 'none' ? null : model,
  };
}

export interface RunningApp {
  url: string;
  server: Server;
  /** Stops the server and the automation loop, and closes the database. */
  stop: () => Promise<void>;
}

/** Starts SAM: the screens, the app API and the automation loop. Listens on 127.0.0.1 only. */
export async function startApp(
  options: AppCliOptions & {
    webDir?: string;
    registry?: ActionRegistry;
    chatModel?: ChatModel;
    /** How often automations move on. Default 15 seconds. */
    tickMs?: number;
    /** Where background problems are reported. Default: standard error. */
    onError?: (error: unknown) => void;
  },
): Promise<RunningApp> {
  const workspace = initWorkspace(options.workspace, { name: 'SAM' });
  const db = openWorkspaceDatabase(workspace);
  const ctx = createCtx(db);
  const registry = options.registry ?? builtInActions();
  const model =
    options.chatModel ??
    (options.model === null ? null : createOllamaModel({ model: options.model }));
  const server = createSamServer({
    ctx,
    app: { model, registry },
    ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', resolve);
  });
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    tick(ctx, registry)
      .catch(
        options.onError ?? ((e: unknown) => process.stderr.write(`Automations: ${String(e)}\n`)),
      )
      .finally(() => {
        busy = false;
      });
  }, options.tickMs ?? 15_000);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    server,
    stop: () =>
      new Promise<void>((resolve) => {
        clearInterval(timer);
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}

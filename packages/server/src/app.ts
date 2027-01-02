import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import {
  aiStopped,
  createCtx,
  createLocalEngine,
  createOllamaModel,
  initWorkspace,
  openWorkspaceDatabase,
  protectSecrets,
  DATABASE_FILE,
  fileState,
  tellAboutRecoveryCode,
  unlockWithStore,
  warmAssistant,
  recommendedModel,
  resolveWorkspaceRoot,
  SamError,
  isSamError,
  privately,
  reachSettings,
  recordWhatLeaves,
  stoppable,
  withOtherEngine,
  withLine,
  withReceipts,
  type ActionRegistry,
  type ChatModel,
  type Ctx,
  type KeyStore,
  macListener,
} from '@sam/core';
import { createBackground, type Background, type ConnectionDeps } from './connections.js';
import type { ReadFileVault } from './diskEncryption.js';
import { listen } from './listen.js';
import { askAboutNewerData, askForKey } from './unlockPage.js';
import { createStaysOn } from './staysOn.js';
import { createNightWatch } from './nightWatch.js';
import { createUpdates, type UpdateParts } from './updates.js';
import { createPractice, type Practice } from './practice.js';
import type { AppOptions } from './api.js';
import { createOutside, type NetworkCard } from './outside.js';
import { createSamServer, samListener, type SamServerOptions } from './server.js';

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
  /** The computer's memory: picks the 3B model on computers under 16 GB. */
  memoryBytes: number = totalmem(),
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
  const model = values.get('--model') ?? env.SAM_MODEL ?? recommendedModel(memoryBytes);
  return {
    workspace: values.get('--workspace') ?? resolveWorkspaceRoot(env, home, platform),
    port,
    model: model === 'none' ? null : model,
  };
}

export interface RunningApp {
  url: string;
  server: Server;
  /** The open workspace (for tests and tools running in the same process). */
  ctx: Ctx;
  background: Background;
  practice: Practice;
  /** Stops the server and the background work, and closes the database. */
  stop: () => Promise<void>;
}

/**
 * Starts SAM: the screens, the app API, the automations and the background work (mailbox,
 * relay, Stripe, invoices, scores). Listens on 127.0.0.1 only.
 */
export async function startApp(
  options: AppCliOptions & {
    webDir?: string;
    /** For tests: replaces the automation steps (no background work then). */
    registry?: ActionRegistry;
    chatModel?: ChatModel;
    /** How often automations move on. Default 15 seconds. */
    tickMs?: number;
    /** If the port is busy, try up to this many next ports. Default 0. */
    portTries?: number;
    /** Where background problems are reported. Default: standard error. */
    onError?: (error: unknown) => void;
    /** For tests: how outside services are reached. */
    deps?: ConnectionDeps;
    /** When background jobs first run (default within 5 seconds) and the AI gets ready (20). */
    firstRunMs?: number;
    /**
     * SAM's own AI engine (llama-server inside SAM.app). Its model is kept in `dir`, by
     * default the workspace's "ai" folder. Left out: the AI is reached through Ollama.
     */
    localAi?: { serverPath: string; dir?: string; memoryBytes?: number };
    /** Where the key that encrypts the connections' secrets is kept. Left out: not encrypted. */
    keyStore?: (workspaceId: string) => KeyStore;
    /** Told the address where SAM asks for the recovery code, when the data can't be opened. */
    onLocked?: (url: string) => void;
    /** Asks the Mac whether FileVault is on. */
    fileVault?: ReadFileVault;
    /** How an AI app outside SAM starts SAM's connector. */
    aiApp?: { node: string; script: string };
    /** The relay's program, for the owner to put online. */
    relayFile?: string;
    /** For tests: which networks there are, so nothing listens beyond this computer. */
    outside?: { cards?: () => NetworkCard[]; port?: number; idleMs?: number; newsMs?: number };
    /** The program in SAM.app that writes down recordings (packaging/mac/SamSpeech.swift). */
    speechHelper?: string;
    /** How new versions of SAM are fetched and put in place (updates.ts). */
    updates?: UpdateParts;
  },
): Promise<RunningApp> {
  const workspace = initWorkspace(options.workspace, { name: 'SAM' });
  const store = options.keyStore?.(workspace.manifest.id);
  const file = workspace.path(DATABASE_FILE);
  let at = options.port;
  let dataKey = store === undefined ? null : unlockWithStore(file, store);
  if (store !== undefined && dataKey === null && fileState(file) === 'locked') {
    const { portTries = 0, onLocked: waiting } = options;
    ({ key: dataKey, port: at } = await askForKey({ file, store, port: at, portTries, waiting }));
  }
  const openData = () => openWorkspaceDatabase(workspace, { restore: true });
  let db;
  try {
    db = openData();
  } catch (error) {
    const newer = isSamError(error, 'MIGRATION_INVALID') && error.details?.newerData === true;
    const { portTries = 0, onLocked: waiting } = options;
    if (!newer || waiting === undefined) throw error;
    ({ port: at } = await askAboutNewerData({ workspace, port: at, portTries, waiting }));
    db = openData();
  }
  if (store !== undefined) protectSecrets(db, store);
  const ctx = createCtx(db);
  // From here on, whatever goes out of this computer is on the page “What left this Mac”.
  const stopRecording = recordWhatLeaves(ctx);
  tellAboutRecoveryCode(ctx);
  const engine =
    options.model === null || options.localAi === undefined
      ? null
      : createLocalEngine({
          serverPath: options.localAi.serverPath,
          dir: options.localAi.dir ?? join(options.workspace, 'ai'),
          model: options.model,
          idleMs: () => (reachSettings(ctx).light ? 2 : 15) * 60_000,
          ...(options.localAi.memoryBytes === undefined
            ? {}
            : { memoryBytes: options.localAi.memoryBytes }),
          ...(options.deps?.fetch === undefined ? {} : { fetch: options.deps.fetch }),
        });
  // Install, open, use: the one-time model download starts by itself, and is tried again
  // every 5 minutes if it stopped (it carries on where it left off).
  let retry: NodeJS.Timeout | null = null;
  if (engine !== null) {
    const download = () => {
      if (aiStopped(ctx) === null) engine.download();
    };
    download();
    retry = setInterval(download, 5 * 60_000);
    retry.unref();
  }
  const localModel =
    options.chatModel ??
    engine?.chatModel ??
    (options.model === null ? null : createOllamaModel({ model: options.model }));
  // Whatever asks it, the AI answers nothing while all AI is switched off, and never sees
  // private details.
  const model =
    localModel === null
      ? null
      : withLine(
          stoppable(
            ctx,
            withReceipts(
              ctx,
              privately(
                ctx,
                withOtherEngine(
                  ctx,
                  localModel,
                  options.deps?.fetch === undefined ? {} : { fetch: options.deps.fetch },
                ),
              ),
            ),
          ),
        );
  const listener =
    options.deps?.listener ??
    (options.speechHelper === undefined ? undefined : macListener(options.speechHelper));
  const updates =
    options.updates === undefined ? undefined : createUpdates(ctx, workspace, options.updates);
  const staysOn = createStaysOn(ctx, {
    app: options.updates?.app?.path ?? null,
    mac: options.updates !== undefined && process.platform === 'darwin',
  });
  const night = createNightWatch({ stepAside: () => model?.stepAside() });
  const release = options.updates?.app?.release;
  const background = createBackground(ctx, {
    ...(updates === undefined ? {} : { updates }),
    model: options.model,
    chatModel: model,
    engine,
    ...(options.onError === undefined ? {} : { onError: (_job, e) => options.onError?.(e) }),
    deps: { ...options.deps, ...(listener === undefined ? {} : { listener }) },
    workspace,
    night,
  });
  const registry = options.registry ?? background.registry;
  const practice = createPractice({
    ctx,
    workspace,
    model: options.model,
    chatModel: localModel === null ? null : stoppable(ctx, localModel),
    ...(options.tickMs === undefined ? {} : { tickMs: options.tickMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  const served: SamServerOptions & { app: AppOptions } = {
    ctx,
    app: {
      practice,
      model,
      registry,
      channels: { email: background.email, sms: background.sms },
      connections: background.connections,
      workspace,
      ...(updates === undefined ? {} : { updates }),
      staysOn,
      night,
      ...(release === undefined
        ? {}
        : {
            about: {
              version: release.version,
              build: release.build,
              support: release.support === '' ? null : release.support,
            },
          }),
      ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
      ...(dataKey === null ? {} : { dataKey }),
      ...(options.fileVault === undefined ? {} : { fileVault: options.fileVault }),
      ...(options.relayFile === undefined ? {} : { relayFile: options.relayFile }),
      ...(options.aiApp === undefined ? {} : { aiApp: options.aiApp }),
      ...(options.deps?.fetch === undefined ? {} : { fetch: options.deps.fetch }),
      ...(options.deps?.dns === undefined ? {} : { dns: options.deps.dns }),
      ...(options.deps?.readers === undefined ? {} : { readers: options.deps.readers }),
      ...(options.deps?.readBarcode === undefined ? {} : { readBarcode: options.deps.readBarcode }),
      ...(listener === undefined ? {} : { listener }),
    },
    ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
  };
  const report = (error: unknown) => {
    options.onError?.(error);
  };
  const outside = createOutside({
    ctx,
    listener: samListener(served, true),
    app: () => served.app,
    onError: report,
    ...(options.deps?.fetch === undefined ? {} : { fetch: options.deps.fetch }),
    ...options.outside,
  });
  served.app.outside = outside;
  const server = createSamServer(served);
  try {
    await listen(server, at, options.portTries);
  } catch (error) {
    if (retry !== null) clearInterval(retry);
    stopRecording();
    db.close();
    throw error;
  }
  if (options.registry === undefined) {
    background.start({
      everyMs: { automations: options.tickMs ?? 15_000 },
      ...(options.firstRunMs === undefined ? {} : { firstRunMs: options.firstRunMs }),
    });
  }
  // After an update SAM's instructions are new, and reading them takes a minute or two: done now,
  // so nobody waits for it with a question. It is skipped when they were read before.
  const ready = setTimeout(() => {
    const { light, otherEngine } = reachSettings(ctx);
    const may = aiStopped(ctx) === null && !light && !otherEngine;
    if (engine?.status().downloaded !== true || model === null || !may) return;
    void warmAssistant(ctx, model, { registry, apps: true, ifUnread: true }).catch(() => undefined);
  }, options.firstRunMs ?? 20_000);
  ready.unref();
  // Opens only what the owner switched on; with everything off this does nothing.
  void outside.sync().catch(report);
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    server,
    ctx,
    background,
    practice,
    stop: () =>
      new Promise<void>((resolve) => {
        if (retry !== null) clearInterval(retry);
        clearTimeout(ready);
        background.stop();
        staysOn.stop();
        practice.close();
        void outside.stop();
        server.closeAllConnections();
        server.close(() => {
          stopRecording();
          db.close();
          void (engine?.stop() ?? Promise.resolve()).then(resolve);
        });
      }),
  };
}

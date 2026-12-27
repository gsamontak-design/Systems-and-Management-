import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { SamError } from '../errors.js';
import { randomToken } from '../security/secrets.js';
import {
  createOpenAiCompatibleModel,
  type AiMessage,
  type ChatModel,
  type ChatOptions,
} from './model.js';
import { GRANITE_MODELS, recommendedModel, type PullProgress } from './setup.js';

/**
 * "Systems and Management AI": SAM's own local AI. The engine (llama.cpp's llama-server, MIT)
 * ships inside SAM.app; the Granite model comes once from IBM's page on Hugging Face and is
 * checked against a fixed fingerprint. Nothing else to install, and nothing leaves the
 * computer: the engine listens on 127.0.0.1 only and needs a key only SAM knows.
 */
export const SAM_AI_NAME = 'Systems and Management AI';

export interface ModelFile {
  repo: string;
  /** The repository version the fingerprint belongs to. */
  revision: string;
  file: string;
  bytes: number;
  sha256: string;
}

/** IBM's official Granite 4.2 files (Apache 2.0), one per model name SAM uses. */
export const MODEL_FILES: Readonly<Record<string, ModelFile>> = {
  'granite4.2:8b': {
    repo: 'ibm-granite/granite-4.2-8b-GGUF',
    revision: '40810e10af3567962da08f06a982d795f4238bd5',
    file: 'granite-4.2-8b-Q4_K_M.gguf',
    bytes: 5_347_917_952,
    sha256: '16a9369d0805f80b7377d25d87f937a90c05dc04ad79173a52001e42c9aab311',
  },
  'granite4.2:3b': {
    repo: 'ibm-granite/granite-4.2-3b-GGUF',
    revision: 'c40945d71cd90f249a56985e8155551a9188dc30',
    file: 'granite-4.2-3b-Q4_K_M.gguf',
    bytes: 2_244_011_552,
    sha256: 'e0406663965846ae22a403456eb826ccce5f450840491f71952f18a7cb78e7d5',
  },
};

export function modelFile(model: string): ModelFile {
  const file = MODEL_FILES[model];
  if (file === undefined) {
    throw new SamError('VALIDATION', `${SAM_AI_NAME} has no download for "${model}"`);
  }
  return file;
}

export const modelUrl = (f: ModelFile) =>
  `https://huggingface.co/${f.repo}/resolve/${f.revision}/${f.file}`;

/** Kept free on the disk when saving what the engine has read (about 1 GB). */
const READ_SPARE = 5 * 1024 ** 3;

/** Spare room left on the disk after the model is in. */
const DISK_SPARE = 1024 ** 3;

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Downloads a model file into `dir`, carrying on from where a cut-off download stopped, and
 * keeps it only if its fingerprint matches. Returns the file's path.
 */
export async function downloadModel(
  f: ModelFile,
  dir: string,
  onProgress: (p: PullProgress) => void,
  options: { fetch?: typeof fetch; signal?: AbortSignal; url?: string } = {},
): Promise<string> {
  const target = join(dir, f.file);
  if (existsSync(target)) return target; // only ever renamed into place after the check
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    // e.g. the folder is a link to an external drive that is not plugged in
    throw new SamError(
      'CONFLICT',
      `${SAM_AI_NAME} could not make its folder on this computer. If it lives on an external drive, plug the drive in and try again.`,
      { cause: error },
    );
  }
  const part = `${target}.part`;
  let have = existsSync(part) ? statSync(part).size : 0;
  if (have > f.bytes) {
    rmSync(part);
    have = 0;
  }
  const { bavail, bsize } = statfsSync(dir);
  const needed = f.bytes - have + DISK_SPARE;
  if (bavail * bsize < needed) {
    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    throw new SamError(
      'CONFLICT',
      `Not enough free disk space: ${SAM_AI_NAME} needs ${gb(needed)} GB and ${gb(bavail * bsize)} GB is free.`,
    );
  }
  if (have < f.bytes) {
    const fetchImpl = options.fetch ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(options.url ?? modelUrl(f), {
        headers: have > 0 ? { Range: `bytes=${String(have)}-` } : {},
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw new SamError(
        'CONFLICT',
        'Could not reach Hugging Face. Check the internet connection and try again.',
        { cause: error },
      );
    }
    if (res.status === 200)
      have = 0; // the server sent the whole file
    else if (res.status !== 206 || res.body === null) {
      throw new SamError(
        'CONFLICT',
        `Hugging Face answered ${String(res.status)}. Try again later.`,
      );
    }
    const out = createWriteStream(part, { flags: have === 0 ? 'w' : 'a' });
    const failed = new Promise<never>((_, reject) => out.once('error', reject));
    let lastPercent = -1;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        have += chunk.byteLength;
        if (!out.write(chunk)) await Promise.race([once(out, 'drain'), failed]);
        const percent = Math.min(99, Math.floor((have / f.bytes) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          onProgress({ status: 'downloading', percent });
        }
      }
    } catch (error) {
      throw new SamError(
        'CONFLICT',
        'The download stopped. Click set up again to carry on where it left off.',
        { cause: error },
      );
    } finally {
      out.end();
      await once(out, 'close');
    }
  }
  onProgress({ status: 'checking the download', percent: 99 });
  if (statSync(part).size !== f.bytes || (await fileSha256(part)) !== f.sha256) {
    rmSync(part, { force: true });
    throw new SamError(
      'CONFLICT',
      'The downloaded model was damaged, so it was removed. Try again.',
    );
  }
  renameSync(part, target);
  onProgress({ status: 'done', percent: 100 });
  return target;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => {
        resolve(port);
      });
    });
  });
}

export interface LocalEngineOptions {
  /** The bundled llama-server program. */
  serverPath: string;
  /** Where models, the engine's key and its process id are kept. */
  dir: string;
  model: string;
  /**
   * How much text the model reads at once. Default 16384: SAM's instructions and tools alone
   * are about 8,600 tokens (Ollama cut them silently at 8192; llama-server refuses instead).
   */
  contextTokens?: number;
  /** The engine stops after this long without a request, to free memory. Default 15 min. */
  idleMs?: number | (() => number);
  /** How long the first answer after a start may take. Default 5 minutes. */
  firstAnswerTimeoutMs?: number;
  /** How long the model may take to load. Default 3 minutes. */
  startTimeoutMs?: number;
  /** The computer's memory. Under 16 GB the AI is not offered (Sam's decision, 2026-12-06). */
  memoryBytes?: number;
  /** For tests. */
  spawn?: typeof nodeSpawn;
  fetch?: typeof fetch;
}

export interface LocalEngineStatus {
  /** The model file is downloaded and checked. */
  downloaded: boolean;
  /** The engine is loaded right now (it starts by itself on the first request). */
  running: boolean;
  download: { model: string; status: string; percent: number | null; error: string | null } | null;
  /** Size of the one-time download. */
  downloadBytes: number;
  /** Why the AI cannot run on this computer, or null. */
  unavailable: string | null;
}

export interface LocalEngine {
  chatModel: ChatModel;
  status: () => LocalEngineStatus;
  /** Starts the one-time download (no-op while one is running or when already done). */
  download: () => void;
  stop: () => Promise<void>;
}

/** Runs SAM's own AI: download once, then start on demand and stop when idle. */
export function createLocalEngine(options: LocalEngineOptions): LocalEngine {
  const f = modelFile(options.model);
  const modelsDir = join(options.dir, 'models');
  const modelPath = join(modelsDir, f.file);
  const pidFile = join(options.dir, 'engine.pid');
  const keyFile = join(options.dir, 'engine.key');
  /** What the engine has read of SAM's instructions, kept for the next start. */
  const readDir = join(options.dir, 'read');
  const spawnImpl = options.spawn ?? nodeSpawn;
  const fetchImpl = options.fetch ?? fetch;
  const idle = options.idleMs ?? 15 * 60_000;
  const contextTokens = options.contextTokens ?? 16_384;

  let child: ChildProcess | null = null;
  let starting: Promise<{ baseUrl: string; key: string }> | null = null;
  let busy = 0;
  /** The first answer after a start reads SAM's long instructions from scratch. */
  let cold = true;
  /** Which instructions the engine read last; another job's push SAM's own out of its memory. */
  let lastRead = '';
  let idleTimer: NodeJS.Timeout | null = null;
  let download: LocalEngineStatus['download'] = null;
  const memory = options.memoryBytes ?? totalmem();
  const unavailable =
    recommendedModel(memory) === GRANITE_MODELS.standard
      ? null
      : `${SAM_AI_NAME} needs a computer with 16 GB of memory; this one has ${String(Math.round(memory / 1024 ** 3))} GB. Everything else in SAM works as usual.`;

  const killChild = () => child?.kill('SIGKILL');

  /** An engine left behind by a SAM that was force-quit. */
  function stopLeftover() {
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, 'utf8'));
    try {
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
    rmSync(pidFile, { force: true });
  }

  async function start(): Promise<{ baseUrl: string; key: string }> {
    if (unavailable !== null) throw new SamError('CONFLICT', unavailable);
    if (!existsSync(modelPath)) {
      if (download !== null && download.error === null) {
        throw new SamError(
          'CONFLICT',
          `${SAM_AI_NAME} is still getting ready (one-time download, ${String(download.percent ?? 0)}% done). It will answer as soon as it is ready.`,
        );
      }
      throw new SamError(
        'CONFLICT',
        `${SAM_AI_NAME} isn't set up yet. Click "Set up ${SAM_AI_NAME}" to download it (one time).`,
      );
    }
    // After an update macOS may ask whether SAM may use the drive its AI is on. Opening the file
    // here waits for that answer in the background, so the rest of SAM keeps working.
    try {
      await open(modelPath).then((file) => file.close());
    } catch (error) {
      throw new SamError(
        'CONFLICT',
        `SAM may not open the folder ${SAM_AI_NAME} is in. Allow it in System Settings > Privacy & Security > Files & Folders, then try again.`,
        { cause: error },
      );
    }
    stopLeftover();
    const port = await freePort();
    const key = randomToken(24);
    mkdirSync(readDir, { recursive: true, mode: 0o700 });
    writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
    const proc = spawnImpl(
      options.serverPath,
      [
        ...['--model', modelPath, '--host', '127.0.0.1', '--port', String(port)],
        ...['--ctx-size', String(contextTokens), '--parallel', '1', '--n-gpu-layers', '999'],
        // 8-bit memory for the text read so far: half the memory, same answers in practice.
        ...['--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0', '--flash-attn', 'on'],
        // Other prompts it has read stay in memory up to 1.5 GB (the engine's own limit is 8).
        ...['--slot-save-path', readDir, '--cache-ram', '1536'],
        ...['--jinja', '--reasoning', 'off', '--no-webui', '--api-key-file', keyFile],
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child = proc;
    let log = '';
    proc.stderr.on('data', (d: Buffer) => {
      log = (log + d.toString()).slice(-2000);
    });
    const exited = new Promise<never>((_, reject) => {
      proc.once('error', (error) => {
        reject(new SamError('CONFLICT', `${SAM_AI_NAME} could not start`, { cause: error }));
      });
      proc.once('exit', (code) => {
        reject(
          new SamError(
            'CONFLICT',
            `${SAM_AI_NAME} stopped while starting (${String(code)}): ${log.trim().split('\n').pop() ?? ''}`,
          ),
        );
      });
    });
    exited.catch(() => undefined);
    proc.once('exit', () => {
      if (child === proc) {
        child = null;
        cold = true;
        lastRead = '';
        starting = null;
        rmSync(pidFile, { force: true });
      }
    });
    if (proc.pid !== undefined) writeFileSync(pidFile, String(proc.pid));
    process.once('exit', killChild);
    const baseUrl = `http://127.0.0.1:${String(port)}`;
    const deadline = Date.now() + (options.startTimeoutMs ?? 180_000);
    const healthy = async () => {
      for (;;) {
        try {
          if ((await fetchImpl(`${baseUrl}/health`)).ok) return;
        } catch {
          // still loading
        }
        if (Date.now() > deadline) {
          throw new SamError('CONFLICT', `${SAM_AI_NAME} took too long to start`);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    try {
      await Promise.race([healthy(), exited]);
    } catch (error) {
      proc.kill('SIGKILL');
      throw error;
    }
    return { baseUrl, key };
  }

  function ensure() {
    starting ??= start().catch((error: unknown) => {
      starting = null;
      throw error;
    });
    return starting;
  }

  async function stop() {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
    const proc = child;
    starting = null;
    if (proc === null) return;
    process.off('exit', killChild);
    const gone = once(proc, 'exit');
    proc.kill('SIGTERM');
    const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
    await gone;
    clearTimeout(timer);
  }

  /** The file for what the engine reads first: SAM's instructions and tools. */
  const readFile = (messages: AiMessage[], tools: ChatOptions['tools']) =>
    `${createHash('sha256')
      .update(JSON.stringify([f.sha256, contextTokens, messages[0]?.content, tools ?? []]))
      .digest('hex')
      .slice(0, 24)}.bin`;

  /**
   * Saves or brings back what the engine has read. Only ever a shortcut: false when it
   * fails, null when the engine gives no answer in time (it may be busy with a long one).
   */
  async function slot(
    at: { baseUrl: string; key: string },
    action: 'save' | 'restore',
    filename: string,
  ): Promise<boolean | null> {
    try {
      const res = await fetchImpl(`${at.baseUrl}/slots/0?action=${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at.key}` },
        body: JSON.stringify({ filename }),
        signal: AbortSignal.timeout(60_000),
      });
      return res.ok;
    } catch (error) {
      return (error as Error).name === 'TimeoutError' ? null : false;
    }
  }

  /** Keeps the newest one only; a copy that can't be read back is removed. */
  async function keepRead(at: { baseUrl: string; key: string }, filename: string) {
    const path = join(readDir, filename);
    if (existsSync(path)) return;
    for (const old of readdirSync(readDir)) rmSync(join(readDir, old), { force: true });
    const { bavail, bsize } = statfsSync(readDir);
    if (bavail * bsize < READ_SPARE) return;
    if (!(await slot(at, 'save', filename))) rmSync(path, { force: true });
    else if (existsSync(path)) chmodSync(path, 0o600);
  }

  const chatModel: ChatModel = {
    name: options.model,
    chat: async (messages, chatOptions) => {
      const read = readFile(messages, chatOptions?.tools);
      if (chatOptions?.ifUnread === true && existsSync(join(readDir, read))) {
        return { content: '', toolCalls: [] };
      }
      busy += 1;
      if (idleTimer !== null) clearTimeout(idleTimer);
      try {
        const at = await ensure();
        const { baseUrl, key } = at;
        const other = read !== lastRead;
        lastRead = read;
        if (
          other &&
          existsSync(join(readDir, read)) &&
          (await slot(at, 'restore', read)) === false
        ) {
          rmSync(join(readDir, read), { force: true });
        }
        const reply = await createOpenAiCompatibleModel({
          baseUrl,
          model: options.model,
          apiKey: key,
          contextTokens,
          fetch: fetchImpl,
          // Later answers reuse what the engine already read, so they are much quicker.
          ...(cold ? { timeoutMs: options.firstAnswerTimeoutMs ?? 300_000 } : {}),
        }).chat(messages, chatOptions);
        cold = false;
        if (chatOptions?.keep === true) await keepRead(at, read);
        return reply;
      } finally {
        busy -= 1;
        if (busy === 0) {
          idleTimer = setTimeout(() => void stop(), typeof idle === 'number' ? idle : idle());
          idleTimer.unref();
        }
      }
    },
  };

  return {
    chatModel,
    status: () => ({
      downloaded: existsSync(modelPath),
      running: child !== null,
      download,
      downloadBytes: f.bytes,
      unavailable,
    }),
    download: () => {
      if (unavailable !== null || existsSync(modelPath)) return;
      if (download !== null && download.error === null && download.status !== 'done') return;
      const current = { model: options.model, status: 'starting', percent: 0, error: null } as {
        model: string;
        status: string;
        percent: number | null;
        error: string | null;
      };
      download = current;
      void downloadModel(
        f,
        modelsDir,
        (p) => {
          current.status = p.status;
          current.percent = p.percent;
        },
        { fetch: fetchImpl },
      ).catch((error: unknown) => {
        current.error = error instanceof Error ? error.message : String(error);
      });
    },
    stop,
  };
}

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import {
  createLocalEngine,
  downloadModel,
  MODEL_FILES,
  modelFile,
  modelUrl,
  SAM_AI_NAME,
  type ModelFile,
} from '../src/ai/engine.js';
import { tempDir } from './helpers.js';

const content = Buffer.from('pretend granite weights '.repeat(200));
const file: ModelFile = {
  repo: 'ibm-granite/test-GGUF',
  revision: 'abc',
  file: 'test.gguf',
  bytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};

function stream(data: Buffer, failAfter = false): ReadableStream<Uint8Array> {
  const half = Math.ceil(data.length / 2);
  let step = 0;
  return new ReadableStream({
    pull(c) {
      step += 1;
      if (step === 1) c.enqueue(new Uint8Array(data.subarray(0, half)));
      else if (failAfter) c.error(new Error('connection reset'));
      else {
        c.enqueue(new Uint8Array(data.subarray(half)));
        c.close();
      }
    },
  });
}

describe('the Granite model download', () => {
  it('knows IBM’s official files and their fixed fingerprints', () => {
    expect(modelFile('granite4.2:8b').repo).toBe('ibm-granite/granite-4.2-8b-GGUF');
    expect(modelUrl(modelFile('granite4.2:3b'))).toBe(
      'https://huggingface.co/ibm-granite/granite-4.2-3b-GGUF/resolve/c40945d71cd90f249a56985e8155551a9188dc30/granite-4.2-3b-Q4_K_M.gguf',
    );
    for (const f of Object.values(MODEL_FILES)) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => modelFile('llama3')).toThrow('has no download for "llama3"');
  });

  it('downloads, checks the fingerprint and reports progress', async () => {
    const dir = tempDir('dl');
    const seen: string[] = [];
    const fetchMock = vi.fn(() => Promise.resolve(new Response(stream(content), { status: 200 })));
    const path = await downloadModel(file, dir, (p) => seen.push(p.status), {
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(readFileSync(path)).toEqual(content);
    expect(seen).toContain('downloading');
    expect(seen.at(-1)).toBe('done');
    // Already there: no second download.
    await downloadModel(file, dir, () => undefined, {
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('carries on from where a cut-off download stopped', async () => {
    const dir = tempDir('resume');
    const fails = () => Promise.resolve(new Response(stream(content, true), { status: 200 }));
    await expect(
      downloadModel(file, dir, () => undefined, { fetch: fails as unknown as typeof fetch }),
    ).rejects.toThrow('carry on where it left off');
    const have = readFileSync(join(dir, 'test.gguf.part')).length;
    expect(have).toBeGreaterThan(0);
    let range = '';
    const rest = (_url: string, init?: RequestInit) => {
      range = (init?.headers as Record<string, string>).Range ?? '';
      return Promise.resolve(new Response(content.subarray(have), { status: 206 }));
    };
    const path = await downloadModel(file, dir, () => undefined, {
      fetch: rest as unknown as typeof fetch,
    });
    expect(range).toBe(`bytes=${String(have)}-`);
    expect(readFileSync(path)).toEqual(content);
  });

  it('starts over when the server sends the whole file, and drops a damaged one', async () => {
    const dir = tempDir('damaged');
    writeFileSync(join(dir, 'test.gguf.part'), content.subarray(0, 10));
    const whole = () => Promise.resolve(new Response(content, { status: 200 }));
    await downloadModel(file, dir, () => undefined, { fetch: whole as unknown as typeof fetch });
    expect(readFileSync(join(dir, 'test.gguf'))).toEqual(content);

    const dir2 = tempDir('damaged');
    const wrong = () =>
      Promise.resolve(new Response(Buffer.alloc(content.length), { status: 200 }));
    await expect(
      downloadModel(file, dir2, () => undefined, { fetch: wrong as unknown as typeof fetch }),
    ).rejects.toThrow('was damaged');
    expect(existsSync(join(dir2, 'test.gguf.part'))).toBe(false);
    expect(existsSync(join(dir2, 'test.gguf'))).toBe(false);
  });

  it('explains plain problems: offline, server errors, too big a part, no disk space', async () => {
    const dir = tempDir('problems');
    const offline = () => Promise.reject(new Error('ENOTFOUND'));
    await expect(
      downloadModel(file, dir, () => undefined, { fetch: offline as unknown as typeof fetch }),
    ).rejects.toThrow('Could not reach Hugging Face');
    const busy = () => Promise.resolve(new Response('busy', { status: 503 }));
    await expect(
      downloadModel(file, dir, () => undefined, { fetch: busy as unknown as typeof fetch }),
    ).rejects.toThrow('Hugging Face answered 503');
    writeFileSync(join(dir, 'test.gguf.part'), Buffer.concat([content, content]));
    const whole = () => Promise.resolve(new Response(content, { status: 200 }));
    await downloadModel(file, dir, () => undefined, { fetch: whole as unknown as typeof fetch });
    expect(readFileSync(join(dir, 'test.gguf'))).toEqual(content);
    await expect(
      downloadModel({ ...file, file: 'huge.gguf', bytes: 1e18 }, dir, () => undefined),
    ).rejects.toThrow('Not enough free disk space');
    symlinkSync(join(dir, 'unplugged-drive'), join(dir, 'ai'));
    await expect(downloadModel(file, join(dir, 'ai', 'models'), () => undefined)).rejects.toThrow(
      'plug the drive in',
    );
  });
});

class FakeChild extends EventEmitter {
  pid = 4242;
  stderr = new EventEmitter();
  killed: string[] = [];
  kill(signal: string) {
    this.killed.push(signal);
    setImmediate(() => this.emit('exit', null));
    return true;
  }
}

function engineSetup(options: { failStart?: boolean; idleMs?: number } = {}) {
  const dir = tempDir('engine');
  mkdirSync(join(dir, 'models'), { recursive: true });
  writeFileSync(join(dir, 'models', MODEL_FILES['granite4.2:3b']?.file ?? ''), 'x');
  const children: FakeChild[] = [];
  const spawns: string[][] = [];
  const spawnFake = ((_cmd: string, args: string[]) => {
    const child = new FakeChild();
    children.push(child);
    spawns.push(args);
    if (options.failStart === true) {
      setImmediate(() => {
        child.stderr.emit('data', Buffer.from('loading\nerror: out of memory\n'));
        child.emit('exit', 1);
      });
    }
    return child;
  }) as unknown as typeof spawn;
  const auth: string[] = [];
  let healthChecks = 0;
  const fetchFake = ((url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) {
      healthChecks += 1;
      return healthChecks === 1
        ? Promise.reject(new Error('ECONNREFUSED'))
        : Promise.resolve(new Response('{}'));
    }
    auth.push((init?.headers as Record<string, string>).Authorization ?? '');
    return Promise.resolve(
      Response.json({
        choices: [
          {
            message: {
              content: '',
              tool_calls: [{ id: 'c1', function: { name: 'list_tasks', arguments: '{}' } }],
            },
          },
        ],
      }),
    );
  }) as typeof fetch;
  const engine = createLocalEngine({
    serverPath: '/Applications/SAM.app/Contents/Resources/ai/llama-server',
    dir,
    model: 'granite4.2:3b',
    memoryBytes: 16 * 1024 ** 3,
    spawn: spawnFake,
    fetch: fetchFake,
    idleMs: options.idleMs ?? 60_000,
  });
  return { dir, engine, children, spawns, auth };
}

describe("SAM's own AI engine", () => {
  it('starts on the first request, on this computer only, with a private key', async () => {
    const { dir, engine, children, spawns, auth } = engineSetup();
    expect(engine.status()).toMatchObject({ downloaded: true, running: false, download: null });
    const reply = await engine.chatModel.chat([{ role: 'user', content: 'my tasks' }]);
    expect(reply.toolCalls[0]?.name).toBe('list_tasks');
    const args = spawns[0] ?? [];
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
    expect(args).toContain('--jinja');
    const key = readFileSync(join(dir, 'engine.key'), 'utf8').trim();
    expect(key.length).toBeGreaterThan(20);
    expect(auth[0]).toBe(`Bearer ${key}`);
    expect(engine.status().running).toBe(true);
    await engine.chatModel.chat([{ role: 'user', content: 'again' }]);
    expect(children).toHaveLength(1); // started once
    await engine.stop();
    expect(children[0]?.killed).toEqual(['SIGTERM']);
    expect(engine.status().running).toBe(false);
    await engine.stop(); // already stopped: nothing to do
  });

  it('stops by itself when idle, to free memory, and stops a leftover engine', async () => {
    const { dir, engine, children } = engineSetup({ idleMs: 5 });
    await engine.chatModel.chat([{ role: 'user', content: 'hi' }]);
    await vi.waitFor(() => {
      expect(engine.status().running).toBe(false);
    });
    expect(children[0]?.killed).toContain('SIGTERM');
    // A pid file from a force-quit SAM is cleared before the next start.
    writeFileSync(join(dir, 'engine.pid'), '999999999');
    await engine.chatModel.chat([{ role: 'user', content: 'hi' }]);
    expect(readFileSync(join(dir, 'engine.pid'), 'utf8')).toBe('4242');
    await engine.stop();
  });

  it('waits in the background while macOS asks about its drive, and says so when refused', async () => {
    const { dir, engine } = engineSetup();
    const model = join(dir, 'models', MODEL_FILES['granite4.2:3b']?.file ?? '');
    // Opening a pipe nobody writes to waits, just like opening a file macOS asks about.
    rmSync(model);
    execFileSync('mkfifo', [model]);
    const answer = engine.chatModel.chat([{ role: 'user', content: 'hi' }]);
    await new Promise((r) => setTimeout(r, 30)); // everything else keeps running
    expect(engine.status().running).toBe(false);
    writeFileSync(model, 'x');
    await answer;
    await engine.stop();
    chmodSync(model, 0);
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'Files & Folders',
    );
  });

  it('says what went wrong when the engine cannot start', async () => {
    const { engine } = engineSetup({ failStart: true });
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'error: out of memory',
    );
    expect(engine.status().running).toBe(false);
  });

  it('gives the first answer after a start more time (set by firstAnswerTimeoutMs)', async () => {
    const dir = tempDir('engine');
    mkdirSync(join(dir, 'models'), { recursive: true });
    writeFileSync(join(dir, 'models', MODEL_FILES['granite4.2:3b']?.file ?? ''), 'x');
    const engine = createLocalEngine({
      serverPath: '/x/llama-server',
      dir,
      model: 'granite4.2:3b',
      memoryBytes: 16 * 1024 ** 3,
      spawn: (() => new FakeChild()) as unknown as typeof spawn,
      fetch: ((url: string, init?: RequestInit) =>
        url.endsWith('/health')
          ? Promise.resolve(new Response('{}'))
          : new Promise((_, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(new Error('aborted'));
              });
            })) as typeof fetch,
      firstAnswerTimeoutMs: 30,
    });
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'took longer than 0 seconds',
    );
    await engine.stop();
  });

  it('is not offered on computers under 16 GB', async () => {
    const engine = createLocalEngine({
      serverPath: '/x/llama-server',
      dir: tempDir('small'),
      model: 'granite4.2:3b',
      memoryBytes: 8 * 1024 ** 3,
      fetch: () => Promise.reject(new Error('must not download')),
    });
    expect(engine.status().unavailable).toContain('needs a computer with 16 GB of memory');
    engine.download();
    expect(engine.status().download).toBeNull();
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'this one has 8 GB',
    );
  });

  it('asks for the one-click setup until the model is downloaded', async () => {
    const dir = tempDir('engine');
    const engine = createLocalEngine({
      serverPath: '/nowhere/llama-server',
      dir,
      model: 'granite4.2:8b',
      memoryBytes: 16 * 1024 ** 3,
      fetch: () => Promise.reject(new Error('offline')),
    });
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      `${SAM_AI_NAME} isn't set up yet`,
    );
    expect(engine.status()).toMatchObject({ downloaded: false, downloadBytes: 5_347_917_952 });
    engine.download();
    await expect(engine.chatModel.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'still getting ready',
    );
    engine.download(); // a second click while it runs does nothing
    await vi.waitFor(() => {
      expect(engine.status().download?.error).toMatch(/Hugging Face|disk space/);
    });
  });
});

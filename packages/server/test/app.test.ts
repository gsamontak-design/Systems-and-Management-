import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isSamError, MODEL_FILES } from '@sam/core';
import { parseAppArgs, startApp } from '../src/app.js';
import { tempDir } from '../../core/test/helpers.js';

describe('the sam-app command', () => {
  it('reads its options', () => {
    const p = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
      parseAppArgs(argv, env, '/Users/sam', 'darwin', 16 * 1024 ** 3);
    expect(parseAppArgs([], {}, '/Users/sam', 'darwin', 8 * 1024 ** 3).model).toBe('granite4.2:3b');
    expect(p([])).toEqual({
      workspace: '/Users/sam/Library/Application Support/SAM',
      port: 4100,
      model: 'granite4.2:8b',
    });
    expect(p(['--workspace', '/w', '--port', '5000', '--model', 'none'])).toEqual({
      workspace: '/w',
      port: 5000,
      model: null,
    });
    expect(p([], { SAM_PORT: '4200', SAM_MODEL: 'granite4.2:3b' })).toMatchObject({
      port: 4200,
      model: 'granite4.2:3b',
    });
    const fails = (argv: string[]) => {
      try {
        p(argv);
      } catch (e) {
        return isSamError(e, 'VALIDATION') ? e.message : 'other';
      }
      return 'none';
    };
    expect(fails(['--port'])).toContain('Unknown or empty option --port');
    expect(fails(['--bogus', '1'])).toContain('Unknown or empty option --bogus');
    expect(fails(['--port', '70000'])).toContain('--port must be a number');
    expect(fails(['--port', 'abc'])).toContain('--port must be a number');
  });

  it('starts the one-time AI download by itself when SAM carries its own engine', async () => {
    const urls: string[] = [];
    const app = await startApp({
      workspace: tempDir('ws-ai'),
      port: 0,
      model: 'granite4.2:3b',
      localAi: { serverPath: '/nowhere/llama-server', memoryBytes: 16 * 1024 ** 3 },
      deps: {
        fetch: ((url: string) => {
          urls.push(url);
          return Promise.reject(new Error('offline'));
        }) as typeof fetch,
      },
    });
    try {
      const status = await app.background.connections.aiStatus();
      expect(status).toMatchObject({ engine: 'builtin', ready: false });
      expect(status.download).not.toBeNull();
      await vi.waitFor(async () => {
        expect((await app.background.connections.aiStatus()).download?.error).not.toBeNull();
      });
    } finally {
      await app.stop();
    }
  });

  it('reads new instructions into the AI once after an update, not at every start', async () => {
    const dir = tempDir('ready-ai');
    mkdirSync(join(dir, 'models'));
    writeFileSync(join(dir, 'models', MODEL_FILES['granite4.2:3b']?.file ?? ''), 'x');
    // Answers like llama-server, and notes what it was asked.
    const serverPath = join(dir, 'engine.mjs');
    const log = join(dir, 'asked.txt');
    writeFileSync(
      serverPath,
      `#!/usr/bin/env node
import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    if (req.url !== '/health') appendFileSync(${JSON.stringify(log)}, req.url + '\\n');
    if (req.url.includes('action=save'))
      writeFileSync(arg('--slot-save-path') + '/' + JSON.parse(body).filename, 'x');
    res.end(JSON.stringify({ choices: [{ message: { content: 'Hi' } }] }));
  });
}).listen(Number(arg('--port')), '127.0.0.1');
`,
      { mode: 0o755 },
    );
    const open = (firstRunMs?: number) =>
      startApp({
        workspace: join(dir, 'ws'),
        port: 0,
        model: 'granite4.2:3b',
        localAi: { serverPath, dir, memoryBytes: 16 * 1024 ** 3 },
        ...(firstRunMs === undefined ? {} : { firstRunMs }),
      });
    const asked = () => readFileSync(log, 'utf8').trim().split('\n');
    const wanted = ['/v1/chat/completions', '/slots/0?action=save'];
    const first = await open(1);
    await vi.waitFor(
      () => {
        expect(asked()).toEqual(wanted);
      },
      { timeout: 10_000 },
    );
    await first.stop();
    const second = await open(1);
    await new Promise((done) => setTimeout(done, 300));
    expect((await second.background.connections.aiStatus()).ready).toBe(true);
    await second.stop();
    expect(asked()).toEqual(wanted);
  }, 20_000);

  it('serves the screens on this computer only, with a strict content policy', async () => {
    const web = tempDir('web');
    mkdirSync(join(web, 'assets'));
    writeFileSync(join(web, 'index.html'), '<!doctype html><title>SAM</title>');
    writeFileSync(join(web, 'assets', 'app-1.js'), 'console.log(1)');
    writeFileSync(join(web, 'notes.txt'), 'secret');
    const problems: unknown[] = [];
    const app = await startApp({
      workspace: tempDir('ws'),
      port: 0,
      model: 'granite4.2:3b',
      webDir: web,
      tickMs: 20,
      onError: (e) => problems.push(e),
    });
    try {
      expect(app.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const page = await fetch(`${app.url}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(page.headers.get('x-frame-options')).toBe('DENY');
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(await page.text()).toContain('<title>SAM</title>');
      const js = await fetch(`${app.url}/assets/app-1.js`);
      expect(js.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      expect(js.headers.get('cache-control')).toContain('immutable');
      expect((await fetch(`${app.url}/assets/app-1.js`, { method: 'HEAD' })).status).toBe(200);
      // Unknown types, missing files, folders and tricks stay hidden.
      for (const path of [
        '/notes.txt',
        '/missing.js',
        '/assets',
        '/assets/',
        '/%2e%2e/x.js',
        '/a b.js',
      ]) {
        expect((await fetch(`${app.url}${path}`)).status).toBe(404);
      }
      expect((await fetch(`${app.url}/`, { method: 'DELETE' })).status).toBe(404);
      // The app API and the automation loop run too.
      const me = await fetch(`${app.url}/api/needsSetup`, {
        method: 'POST',
        headers: { 'X-SAM-Request': '1' },
      });
      expect(await me.json()).toEqual({ needsSetup: true });
      await new Promise((r) => setTimeout(r, 60));
      expect(problems).toEqual([]);
    } finally {
      await app.stop();
    }
    // A second copy can't take a port that is in use.
    const first = await startApp({ workspace: tempDir('ws2'), port: 0, model: null });
    const port = Number(new URL(first.url).port);
    await expect(startApp({ workspace: tempDir('ws3'), port, model: null })).rejects.toThrow(
      /EADDRINUSE/,
    );
    // The app itself moves to the next free port, and reports background problems.
    const problems2: unknown[] = [];
    const second = await startApp({
      workspace: tempDir('ws4'),
      port,
      model: null,
      portTries: 10,
      firstRunMs: 1,
      onError: (e) => problems2.push(e),
      deps: { fetch: () => Promise.resolve(new Response('x', { status: 500 })) },
    });
    expect(Number(new URL(second.url).port)).toBeGreaterThan(port);
    expect(second.background.connections.status).toBeTypeOf('function');
    await second.stop();
    await first.stop();
  });
});

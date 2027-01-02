import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach } from 'vitest';
import { createUser, seedEvalWorkspace, type Ctx, type Role } from '@sam/core';
import { createSamServer } from '../src/server.js';
import type { AppOptions } from '../src/api.js';
import { makeCtx } from '../../core/test/helpers.js';

/** A signed-in owner talking to the app API over real HTTP, on the evaluation workspace. */
const servers: Server[] = [];
afterEach(async () => {
  const running = servers.splice(0);
  await Promise.all(
    running.map(
      (s) =>
        new Promise<void>((r) =>
          s.close(() => {
            r();
          }),
        ),
    ),
  );
});

export interface Answer {
  status: number;
  body: { result?: unknown; error?: { code: string; message: string } };
}

export async function owner(app: AppOptions = {}) {
  const ctx = makeCtx();
  const ids = seedEvalWorkspace(ctx);
  const server = createSamServer({ ctx, app });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  let cookie = '';
  const call = async (op: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    const set = res.headers.get('set-cookie');
    if (set !== null) cookie = set.split(';')[0] ?? '';
    return { status: res.status, body: (await res.json()) as Answer['body'] };
  };

  const ok = async <T = Record<string, unknown>>(
    op: string,
    args: Record<string, unknown> = {},
  ) => {
    const r = await call(op, args);
    if (r.status !== 200)
      throw new Error(`${op} failed: ${String(r.status)} ${JSON.stringify(r.body)}`);
    return r.body.result as T;
  };
  /** The raw answer, for operations that send a file instead of JSON. */
  const raw = (op: string, args: Record<string, unknown> = {}) =>
    fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
  await call('setup', {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  // A new business starts with the strict switch on. Most tests here are about what it refuses.
  await call('setNothingLeaves', { on: false });
  return { ctx, ids, call, ok, base, raw };
}

/** Signs in a new team member with `role`; returns how they call the app API (status only). */
export async function teammate(ctx: Ctx, base: string, role: Role) {
  const email = `${role}@bloom.example`;
  createUser(ctx, { email, name: role, role, password: 'correct horse battery' });
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
    body: JSON.stringify({ email, password: 'correct horse battery' }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  return async (op: string, args: Record<string, unknown> = {}): Promise<number> => {
    const res = await fetch(`${base}/api/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1', Cookie: cookie },
      body: JSON.stringify(args),
    });
    await res.body?.cancel();
    return res.status;
  };
}

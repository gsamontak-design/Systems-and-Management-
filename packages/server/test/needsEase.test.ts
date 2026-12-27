import { EventEmitter } from 'node:events';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { createStaysOn } from '../src/staysOn.js';
import { makeCtx } from '../../core/test/helpers.js';

it('opens SAM at login and keeps the Mac awake, only when asked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sam on '));
  const kill = vi.fn();
  const start = vi.fn(() => Object.assign(new EventEmitter(), { kill }) as unknown as ChildProcess);
  const ctx = makeCtx();
  const parts = { app: '/Applications/S & M/SAM.app', mac: true, home, start };
  const s = createStaysOn(ctx, parts);
  expect(await s.status()).toEqual({ login: false, awake: false, mac: true });
  expect(start).not.toHaveBeenCalled();
  const file = join(home, 'Library/LaunchAgents/app.sam.desktop.login.plist');
  expect((await s.setLogin(true)).login).toBe(true);
  expect(readFileSync(file, 'utf8')).toContain('/Applications/S &amp; M/SAM.app');
  // Another copy of SAM is not the one that opens.
  expect((await createStaysOn(ctx, { ...parts, app: '/Other/SAM.app' }).status()).login).toBe(false); // prettier-ignore
  await s.setLogin(false);
  expect(existsSync(file)).toBe(false);
  await s.setAwake(true);
  await s.setAwake(true);
  expect(start).toHaveBeenCalledTimes(1);
  s.stop();
  expect(kill).toHaveBeenCalledTimes(1);
  // After a restart it goes on by itself.
  createStaysOn(ctx, parts);
  expect(start).toHaveBeenCalledTimes(2);
  await expect(createStaysOn(ctx, { ...parts, app: null }).setLogin(true)).rejects.toThrow('SAM app'); // prettier-ignore
});

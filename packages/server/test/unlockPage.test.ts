import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFileKey, type KeyStore } from '@sam/core';
import { startApp } from '../src/app.js';
import { tempDir } from '../../core/test/helpers.js';

afterEach(() => {
  setFileKey(null);
});

describe('starting SAM with locked data', () => {
  it('asks for the recovery code when the Keychain has no key, then opens at the same address', async () => {
    const saved: { key: string | null } = { key: null };
    const keyStore = (): KeyStore => ({
      read: () => saved.key,
      add: (k) => {
        saved.key = k;
      },
    });
    const base = { workspace: tempDir('locked'), port: 0, model: null, keyStore, firstRunMs: 1e9 };
    await (await startApp(base)).stop();
    const code = saved.key ?? '';
    saved.key = null;

    const waiting = vi.fn<(url: string) => void>();
    const starting = startApp({ ...base, onLocked: waiting });
    await vi.waitFor(() => {
      expect(waiting).toHaveBeenCalled();
    });
    const url = waiting.mock.calls[0]?.[0] ?? '';
    const send = async (form?: Record<string, string>) =>
      (
        await fetch(
          url,
          form === undefined ? {} : { method: 'POST', body: new URLSearchParams(form) },
        )
      ).text();
    expect(await send()).toContain('SAM&#39;s data is locked');
    expect(await send({ code: 'cd'.repeat(32) })).toContain('does not open this data');
    expect(await send({ again: '1' })).toContain('still has no key that fits');
    expect(saved.key).toBeNull();
    expect(await send({ code })).toContain('Opening SAM');
    const app = await starting;
    expect(app.url).toBe(url);
    expect(saved.key).toBe(code);
    await app.stop();

    // The Keychain is back: no question.
    const again = await startApp({ ...base, onLocked: waiting });
    expect(waiting).toHaveBeenCalledTimes(1);
    await again.stop();
  });
});

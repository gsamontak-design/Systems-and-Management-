import {
  answerRelayHook,
  isSamError,
  nextRelayHooks,
  wantsRelayHooks,
  type ActionRegistry,
  type Ctx,
} from '@sam/core';

/**
 * Keeps asking the online relay for webhooks while automations may answer them. Looked at every
 * minute by the relay job; it stops by itself when switched off or when the relay can't be reached.
 */
export function createHookReplies(options: {
  ctx: Ctx;
  registry: ActionRegistry;
  fetch: typeof fetch;
  onError: (error: unknown) => void;
}): { sync: () => void; stop: () => void } {
  const { ctx, registry, fetch: reach, onError } = options;
  let running = false;
  let stopped = false;
  const cut = new AbortController();
  const stoppable: typeof fetch = (url, init) =>
    reach(url, {
      ...init,
      signal: AbortSignal.any([cut.signal, ...(init?.signal == null ? [] : [init.signal])]),
    });

  async function ask(): Promise<void> {
    while (!stopped && wantsRelayHooks(ctx)) {
      for (const item of await nextRelayHooks(ctx, stoppable)) {
        answerRelayHook(ctx, registry, item, stoppable).catch((error: unknown) => {
          // A post that isn't genuine is only refused, as when it is collected.
          if (!stopped && !isSamError(error)) onError(error);
        });
      }
    }
  }

  return {
    sync: () => {
      if (running || stopped) return;
      running = true;
      // Trouble with the relay itself is told by the relay job, which reaches it every minute.
      void ask()
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    },
    stop: () => {
      stopped = true;
      cut.abort();
    },
  };
}

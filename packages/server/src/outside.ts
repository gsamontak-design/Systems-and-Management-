import type { RequestListener } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { z } from 'zod';
import {
  certificateFingerprint,
  cutOffLeavers,
  dropPush,
  encryptPush,
  getDoor,
  getRelayConnection,
  isPrivateAddress,
  isSamError,
  networkCertificate,
  oldRelay,
  phonesToTell,
  phoneAi,
  phoneTold,
  relayPublicBaseUrl,
  SamError,
  type Ctx,
} from '@sam/core';
import type { AppOptions } from './api.js';
import { answerAi, type Answer, type PassedOn } from './outsideAi.js';
import { answerPhone, newsFor } from './phone.js';
import { createCallAnswers } from './phoneAi.js';

/**
 * What runs while the owner lets people in from outside: an encrypted listener on one network
 * card for the "network" door, and asking the relay for messages for "phones" and "ai".
 * With those doors closed there is no listener, no timer and no request.
 */
export interface NetworkCard {
  name: string;
  address: string;
}

export interface OutsideStatus {
  cards: NetworkCard[];
  /** What to type on the other computer, while the network door is open. */
  network: { addresses: string[]; fingerprint: string } | null;
  /** Why the network door does not work now, though it is switched on. */
  networkProblem: string | null;
  /** The public address of the relay's part for this business. */
  relay: string | null;
  relayProblem: string | null;
  /** The key phones ask notifications with; from the relay. */
  relayReady: boolean;
}

export interface Outside {
  status: () => OutsideStatus;
  /** Makes what runs fit what is switched on. Throws when the relay can't do its part. */
  sync: () => Promise<void>;
  /** The names SAM goes by on the network. */
  networkHosts: () => string[];
  stop: () => Promise<void>;
}

/** The computer's own private IPv4 networks. */
export function networkCards(all = networkInterfaces()): NetworkCard[] {
  return Object.entries(all).flatMap(([name, list]) =>
    (list ?? [])
      .filter((a) => a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address))
      .slice(0, 1)
      .map((a) => ({ name, address: a.address })),
  );
}

const PORT = 4143;
const IDLE_MS = 3000;
const BUSY_MS = 700;
/** After a message, the next one probably comes soon. */
const BUSY_FOR_MS = 60_000;
const NEWS_MS = 30_000;
const TIMEOUT_MS = 20_000;
const DOOR_OF = { phone: 'phones', ai: 'ai', call: 'calls' } as const;

const asksSchema = z.object({
  asks: z.array(
    z.object({
      id: z.string(),
      to: z.enum(['phone', 'ai', 'call']),
      method: z.string(),
      path: z.string(),
      query: z.string(),
      headers: z.record(z.string(), z.string()),
      body: z.string(),
    }),
  ),
});

export function createOutside(options: {
  ctx: Ctx;
  /** Answers a request that came over the network, with the screens. */
  listener: RequestListener;
  app: () => AppOptions;
  fetch?: typeof fetch;
  onError?: (error: unknown) => void;
  /** For tests, which never listen beyond this computer. */
  cards?: () => NetworkCard[];
  port?: number;
  idleMs?: number;
  newsMs?: number;
}): Outside {
  const { ctx } = options;
  const cards = options.cards ?? networkCards;
  const reach = options.fetch ?? fetch;
  // A Mac is found under this name on its own network, whatever address it has today.
  const name = `${hostname()
    .replace(/\.(local|lan|home)$/i, '')
    .toLowerCase()}.local`;

  // ---- The network ----
  let server: { it: Server; card: NetworkCard; port: number; fingerprint: string } | null = null;
  let networkProblem: string | null = null;
  let stopped = false;

  async function closeServer(): Promise<void> {
    const old = server;
    server = null;
    if (old === null) return;
    old.it.closeAllConnections();
    await new Promise<void>((resolve) => {
      old.it.close(() => {
        resolve();
      });
    });
  }

  // One at a time: two at once could leave a listener behind that nothing closes.
  let turn: Promise<void> = Promise.resolve();
  function syncNetwork(): Promise<void> {
    turn = turn.catch(() => undefined).then(fitNetwork);
    return turn;
  }

  async function fitNetwork(): Promise<void> {
    if (stopped) return;
    const door = getDoor(ctx, 'network');
    const card = door.open ? cards().find((c) => c.name === door.card) : undefined;
    networkProblem =
      door.open && card === undefined ? 'This computer is not on that network now.' : null;
    if (card === undefined) {
      await closeServer();
      return;
    }
    if (server?.card.name === card.name && server.card.address === card.address) return;
    await closeServer();
    const certificate = networkCertificate(ctx, name, card.address);
    const it = createServer(
      { key: certificate.key, cert: certificate.cert, minVersion: 'TLSv1.2' },
      options.listener,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        it.once('error', reject);
        it.listen(options.port ?? PORT, card.address, () => {
          it.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      networkProblem = 'Another program uses the place SAM needs on this network.';
      options.onError?.(error);
      return;
    }
    it.on('error', (error) => options.onError?.(error));
    server = {
      it,
      card,
      port: (it.address() as AddressInfo).port,
      fingerprint: certificateFingerprint(certificate.cert),
    };
  }

  const networkHosts = () =>
    server === null
      ? []
      : [name, server.card.address].map((h) => `${h}:${String(server?.port ?? 0)}`);

  // ---- The relay ----
  let relayProblem: string | null = null;
  /** What the relay was last told to let through: `${url} ${phones} ${ai} ${calls}`. */
  let told: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  let busyUntil = 0;
  let newsAt = 0;

  const wanted = () => ({
    phones: getDoor(ctx, 'phones').open,
    ai: getDoor(ctx, 'ai').open,
    calls: phoneAi(ctx) !== null,
  });
  const closed = ({ phones, ai, calls }: ReturnType<typeof wanted>) => !phones && !ai && !calls;
  const answerCall = createCallAnswers(ctx, () => options.app().model ?? null);

  async function relay(method: string, path: string, body?: unknown): Promise<Response> {
    const c = getRelayConnection(ctx);
    if (c === null) throw new SamError('CONFLICT', 'Connect your online relay first');
    return reach(`${c.url}/v1/sites/${c.siteId}/outside${path}`, {
      method,
      headers: {
        authorization: `Bearer ${c.pullKey}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** Tells the relay what to let through. */
  async function tell(): Promise<void> {
    const want = wanted();
    const c = getRelayConnection(ctx);
    const now = `${c?.url ?? ''}/${c?.siteId ?? ''} ${String(want.phones)} ${String(want.ai)} ${String(want.calls)}`;
    if (told === now || (told === null && closed(want))) return;
    const res = await relay('PUT', '', want);
    if (res.status === 404) throw oldRelay('phones and online AI apps');
    if (!res.ok) throw new SamError('CONFLICT', `Your relay answered ${String(res.status)}`);
    told = closed(want) ? null : now;
  }

  async function answerOne(
    ask: PassedOn & { id: string; to: 'phone' | 'ai' | 'call' },
  ): Promise<void> {
    const app = options.app();
    let a: Answer;
    try {
      const c = getRelayConnection(ctx);
      if (c === null || !wanted()[DOOR_OF[ask.to]]) return;
      a =
        ask.to === 'phone'
          ? { status: 200, headers: {}, body: await answerPhone(ctx, app, ask.path, ask.body) }
          : ask.to === 'ai'
            ? await answerAi(ctx, app, relayPublicBaseUrl(c), ask)
            : await answerCall(ask);
    } catch (error) {
      // To a phone only whether it is still connected; the words would not be sealed.
      const gone = isSamError(error);
      if (!gone) options.onError?.(error);
      a = {
        status: gone && error.code === 'NOT_FOUND' ? 410 : gone ? 400 : 500,
        headers: { 'content-type': 'application/json' },
        body: '{"error":"not_answered"}',
      };
    }
    await relay('POST', '/answer', { id: ask.id, ...a });
  }

  async function tellPhones(): Promise<void> {
    cutOffLeavers(ctx);
    const sends: { id: string; until: string; endpoint: string; body: string }[] = [];
    for (const phone of phonesToTell(ctx)) {
      const news = await newsFor(ctx, options.app(), phone);
      if (news === null) continue;
      sends.push({
        id: phone.id,
        until: news.until,
        endpoint: phone.target.endpoint,
        body: encryptPush(phone.target, JSON.stringify({ text: news.text })).toString('base64url'),
      });
    }
    if (sends.length === 0) return;
    const res = await relay('POST', '/push', {
      items: sends.map(({ endpoint, body }) => ({ endpoint, body })),
    });
    if (!res.ok) throw new SamError('CONFLICT', `Your relay answered ${String(res.status)}`);
    const { statuses } = (await res.json()) as { statuses: number[] };
    sends.forEach((s, i) => {
      const status = statuses[i] ?? 0;
      if (status === 404 || status === 410) dropPush(ctx, s.id);
      // Said once: a phone that can't be reached now is not told the same thing for hours.
      phoneTold(ctx, s.id, s.until);
    });
  }

  async function round(): Promise<void> {
    await tell();
    const want = wanted();
    if (closed(want)) return;
    const res = await relay('GET', '/next');
    if (!res.ok) throw new SamError('CONFLICT', `Your relay answered ${String(res.status)}`);
    const { asks } = asksSchema.parse(await res.json());
    if (asks.length > 0) busyUntil = Date.now() + BUSY_FOR_MS;
    // A caller's answer may take a few seconds, and another call must not wait for it.
    for (const a of asks) {
      if (a.to === 'call') answerOne(a).catch((error: unknown) => options.onError?.(error));
    }
    await Promise.all(asks.filter((a) => a.to !== 'call').map(answerOne));
    if (want.phones && Date.now() - newsAt >= (options.newsMs ?? NEWS_MS)) {
      newsAt = Date.now();
      await tellPhones();
    }
    relayProblem = null;
  }

  function next(): void {
    // Goes on until the relay knows that everything is closed.
    if (stopped || timer !== null || (closed(wanted()) && told === null)) return;
    // shortcut: asks every few seconds; a websocket to the relay when that is too slow.
    const idle = options.idleMs ?? IDLE_MS;
    const wait = Date.now() < busyUntil ? Math.min(BUSY_MS, idle) : idle;
    timer = setTimeout(
      () => {
        void round()
          .catch((error: unknown) => {
            relayProblem = isSamError(error) ? error.message : 'The relay can’t be reached now.';
          })
          .finally(() => {
            timer = null;
            if (!stopped) next();
          });
      },
      relayProblem === null ? wait : 15_000,
    );
    timer.unref();
  }

  // The network's address may change, and a card may come and go: looked at while it is open.
  let look: NodeJS.Timeout | null = null;
  function keepLooking(): void {
    const { open } = getDoor(ctx, 'network');
    if (open && look === null && !stopped) {
      look = setInterval(() => {
        syncNetwork().catch((error: unknown) => options.onError?.(error));
      }, 30_000);
      look.unref();
    } else if (!open && look !== null) {
      clearInterval(look);
      look = null;
    }
  }

  return {
    networkHosts,
    status: () => {
      const c = getRelayConnection(ctx);
      return {
        cards: cards(),
        network:
          server === null
            ? null
            : {
                addresses: networkHosts().map((h) => `https://${h}`),
                fingerprint: server.fingerprint,
              },
        networkProblem,
        relay: c === null ? null : relayPublicBaseUrl(c),
        relayProblem,
        relayReady: told !== null,
      };
    },
    sync: async () => {
      await syncNetwork();
      keepLooking();
      try {
        await tell();
        relayProblem = null;
      } finally {
        next();
      }
    },
    stop: async () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      if (look !== null) clearInterval(look);
      await turn.catch(() => undefined);
      await closeServer();
    },
  };
}

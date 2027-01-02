import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { pinnedFetch } from '../security/publicFetch.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { audit } from '../team/audit.js';
import { createOpenAiCompatibleModel, type ChatModel } from './model.js';
import { reachSettings } from './reachSettings.js';
import { nothingLeaves } from './strictAi.js';
import { forOutsideAi } from '../security/wayOut.js';

/**
 * An AI engine on another computer of the business, on the same network: for a computer with
 * too little memory of its own. The owner sets that engine up; SAM only talks to it. What the
 * AI reads (customers' details too) then goes to that computer, so the address has to be inside
 * the business's own network, checked at every question, and the engine has to ask for a key.
 */
const SECRET = 'app:other-engine';

export interface OtherEngineDeps {
  /** Replaces the network (tests); the address is still checked first. */
  fetch?: typeof fetch;
  lookup?: (host: string) => Promise<string[]>;
}
interface Saved {
  address: string;
  model: string;
  key: string;
}

// This computer itself (loopback) is not another computer, and link-local has other uses.
const OWN_4 = new BlockList();
OWN_4.addSubnet('10.0.0.0', 8, 'ipv4');
OWN_4.addSubnet('172.16.0.0', 12, 'ipv4');
OWN_4.addSubnet('192.168.0.0', 16, 'ipv4');
const OWN_6 = new BlockList();
OWN_6.addSubnet('fc00::', 7, 'ipv6');
const onOwnNetwork = (ip: string) =>
  isIP(ip) === 4 ? OWN_4.check(ip, 'ipv4') : isIP(ip) === 6 && OWN_6.check(ip, 'ipv6');

const systemLookup = async (host: string) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

async function ownAddresses(url: URL, deps: OtherEngineDeps): Promise<string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let all: string[];
  try {
    all = isIP(host) === 0 ? await (deps.lookup ?? systemLookup)(host) : [host];
  } catch (error) {
    throw new SamError('CONFLICT', `No computer called ${host} was found on your network`, {
      cause: error,
    });
  }
  // A .local name often has a link-local address beside the usual one: only the usual is used.
  const own = all.filter(onOwnNetwork);
  if (own.length === 0 || all.some((a) => !onOwnNetwork(a) && !/^(fe80:|169\.254\.)/i.test(a))) {
    throw new SamError(
      'VALIDATION',
      `${host} is not a computer on your own network, so SAM sends it nothing`,
    );
  }
  return own;
}

function modelAt(engine: Saved, deps: OtherEngineDeps): ChatModel {
  const model = createOpenAiCompatibleModel({
    model: engine.model,
    apiKey: engine.key,
    timeoutMs: 180_000,
    // Only the path of the local address is used: every question goes to the checked address.
    fetch: async (input, init = {}) => {
      const url = new URL(
        new URL(input instanceof Request ? input.url : input).pathname,
        engine.address,
      );
      const addresses = await ownAddresses(url, deps);
      if (deps.fetch !== undefined) return deps.fetch(url, { ...init, redirect: 'manual' });
      return pinnedFetch(url, addresses, {
        method: 'POST',
        headers: init.headers as Record<string, string>,
        body: init.body as string,
        ...(init.signal == null ? {} : { signal: init.signal }),
      });
    },
  });
  return {
    name: model.name,
    chat: async (...args) => {
      try {
        return await model.chat(...args);
      } catch (error) {
        if (!isSamError(error)) throw error;
        // The address check says itself what is wrong.
        if (isSamError(error.cause)) throw error.cause;
        throw new SamError(
          error.code,
          error.message.startsWith('The local AI is not running')
            ? 'The AI on your other computer can’t be reached. Is that computer on, and its AI running?'
            : error.message.replace('The local AI', 'The AI on your other computer'),
          { cause: error },
        );
      }
    },
  };
}

const saved = (ctx: Ctx): Saved | null => {
  const text = readSecret(ctx, SECRET);
  return text === null ? null : (JSON.parse(text) as Saved);
};

export interface OtherEngineStatus {
  on: boolean;
  address: string | null;
  model: string | null;
}

export function otherEngineStatus(ctx: Ctx): OtherEngineStatus {
  const engine = saved(ctx);
  return {
    on: engine !== null && reachSettings(ctx).otherEngine && !nothingLeaves(ctx),
    address: engine?.address ?? null,
    model: engine?.model ?? null,
  };
}

const engineSchema = z
  .object({
    address: z.string().trim().min(1).max(300),
    model: z
      .string()
      .trim()
      .regex(/^[\w][\w.:/-]{0,199}$/, 'must be the name the engine gives its model'),
    key: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{8,500}$/, 'must be the engine’s key, at least 8 characters'),
    /** The owner read that customers' details go to that computer. */
    understood: z.literal(true, 'tick that you know what goes to that computer'),
  })
  .strict();

/** Asks the engine one small question first; it is kept only when it answers, and asks for its key. */
export async function saveOtherEngine(
  ctx: Ctx,
  input: unknown,
  deps: OtherEngineDeps = {},
): Promise<OtherEngineStatus> {
  const v = parseInput(engineSchema, input, 'other computer');
  const typed = /^https?:\/\//i.test(v.address) ? v.address : `http://${v.address}`;
  const url = URL.canParse(typed) ? new URL(typed) : null;
  if (url?.pathname !== '/' || url.username !== '' || url.password !== '') {
    throw new SamError('VALIDATION', 'Type the address like http://192.168.1.20:8080');
  }
  const engine: Saved = { address: url.origin, model: v.model, key: v.key };
  const hello = [{ role: 'user' as const, content: 'Say OK.' }];
  await modelAt(engine, deps).chat(hello, { maxTokens: 10 });
  let open = false;
  try {
    await modelAt({ ...engine, key: `not-${v.key}` }, deps).chat(hello, { maxTokens: 10 });
    open = true;
  } catch {
    // Refused, as it should be.
  }
  if (open) {
    throw new SamError(
      'CONFLICT',
      'That engine answers without the right key, so anyone on your network could use it. Start it with a key first.',
    );
  }
  saveSecret(ctx, SECRET, JSON.stringify(engine));
  audit(ctx, {
    action: 'ai_reach.engine_saved',
    summary: `Set up the AI on another computer (${url.host})`,
  });
  return otherEngineStatus(ctx);
}

export function removeOtherEngine(ctx: Ctx): OtherEngineStatus {
  ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(SECRET);
  audit(ctx, { action: 'ai_reach.engine_removed', summary: 'Removed the AI on another computer' });
  return otherEngineStatus(ctx);
}

/** This computer's own AI, or the one on the other computer while the owner has that on. */
export function withOtherEngine(ctx: Ctx, own: ChatModel, deps: OtherEngineDeps = {}): ChatModel {
  return {
    name: own.name,
    chat: async (...args) => {
      const engine = reachSettings(ctx).otherEngine && !nothingLeaves(ctx) ? saved(ctx) : null;
      return engine === null
        ? own.chat(...args)
        : forOutsideAi('The AI on your other computer', () => modelAt(engine, deps).chat(...args));
    },
  };
}

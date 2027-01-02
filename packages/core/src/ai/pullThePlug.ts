import { networkInterfaces } from 'node:os';
import { createCtx, timestamp, type Ctx } from '../crm/context.js';
import { listContacts } from '../crm/contacts.js';
import { openDatabase } from '../db/database.js';
import { migrateUp } from '../db/migrate.js';
import { migrations } from '../db/migrations/index.js';
import { isSamError, SamError } from '../errors.js';
import { onWayOut } from '../security/wayOut.js';
import { listTickets } from '../service/tickets.js';
import { addSampleData } from '../start/sampleData.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { askAssistant } from './assistant.js';
import { draftEmail, draftSocialPost, draftTicketReply, summarizeContact } from './helpers.js';
import type { ChatModel } from './model.js';

/**
 * "Pull the plug": the AI does ten jobs on made-up customers while this computer has no internet,
 * so anyone can see that it needs none. The jobs run on a throwaway copy in memory and never touch
 * the business's own records.
 */
export interface PlugJob {
  name: string;
  ok: boolean;
  ms: number;
  /** The start of what the AI answered, or why it didn't. */
  said: string;
}
export interface PlugResult {
  at: string;
  model: string;
  jobs: PlugJob[];
  ms: number;
  /** This computer had no network before the first job and after the last one. */
  offline: boolean;
  /** Connections to the outside that SAM tried while the jobs ran. */
  wentOut: number;
}
const KEY = 'pull_the_plug';
export const lastPlugTest = (ctx: Ctx): PlugResult | null =>
  readMeta(ctx, KEY) as PlugResult | null;

/** Whether this computer is on any network: it asks the computer itself, so nothing goes out. */
export function onANetwork(cards: typeof networkInterfaces = networkInterfaces): boolean {
  return Object.values(cards()).some((addresses) =>
    (addresses ?? []).some(
      (a) => !a.internal && !/^(169\.254\.|fe80:)/i.test(a.address) && a.address !== '',
    ),
  );
}

type Job = [name: string, run: (ctx: Ctx, model: ChatModel) => Promise<string>];
const ask =
  (question: string) =>
  async (ctx: Ctx, model: ChatModel): Promise<string> =>
    (await askAssistant(ctx, model, question, { quick: false, maxSteps: 3 })).reply;
const person = (ctx: Ctx, n: number) => listContacts(ctx, { limit: 8 }).items[n]?.id ?? '';
const ticket = (ctx: Ctx, n: number) => listTickets(ctx, { limit: 8 }).items[n]?.id ?? '';

export const PLUG_JOBS: readonly Job[] = [
  ['Count the customers', ask('How many contacts do I have?')],
  ['Find the overdue tasks', ask('Which tasks are overdue?')],
  ['List the open deals', ask('What deals are open?')],
  ['Find unpaid invoices', ask('Which invoices are not paid yet?')],
  ['Sum up a customer', (c, m) => summarizeContact(c, m, person(c, 0))],
  ['Sum up another customer', (c, m) => summarizeContact(c, m, person(c, 1))],
  ['Answer a support request', async (c, m) => (await draftTicketReply(c, m, ticket(c, 0))).draft],
  ['Answer a second request', async (c, m) => (await draftTicketReply(c, m, ticket(c, 1))).draft],
  ['Write an email', async (c, m) => (await draftEmail(c, m, { about: 'we are closed on Monday' })).body],
  ['Write a post', async (c, m) => (await draftSocialPost(c, m, { channel: 'facebook', about: 'our new opening hours' })).text],
]; // prettier-ignore

function sampleCopy(ctx: Ctx): Ctx {
  const db = openDatabase(':memory:');
  migrateUp(db, migrations);
  const copy = createCtx(db, { now: ctx.now, newId: ctx.newId });
  addSampleData(copy);
  return copy;
}

export async function pullThePlug(
  ctx: Ctx,
  model: ChatModel,
  options: {
    cards?: typeof networkInterfaces;
    onJob?: (done: PlugJob[]) => void;
    signal?: AbortSignal;
  } = {},
): Promise<PlugResult> {
  if (onANetwork(options.cards)) {
    throw new SamError(
      'CONFLICT',
      'This Mac is still on a network. Turn Wi-Fi off and take out any network cable, then try again.',
    );
  }
  let wentOut = 0;
  const stop = onWayOut((way) => {
    wentOut += Number(way.opened);
  });
  const sample = sampleCopy(ctx);
  const jobs: PlugJob[] = [];
  const begun = performance.now();
  try {
    for (const [name, run] of PLUG_JOBS) {
      if (options.signal?.aborted === true) throw new SamError('CONFLICT', 'The test was stopped');
      const start = performance.now();
      let ok = true;
      let said: string;
      try {
        said = (await run(sample, model)).trim();
        ok = said !== '';
      } catch (error) {
        ok = false;
        said = isSamError(error) ? error.message : 'The AI gave no answer';
      }
      jobs.push({ name, ok, ms: Math.round(performance.now() - start), said: said.slice(0, 200) });
      options.onJob?.(jobs);
    }
  } finally {
    stop();
    sample.db.close();
  }
  const result: PlugResult = {
    at: timestamp(ctx),
    model: model.name,
    jobs,
    ms: Math.round(performance.now() - begun),
    offline: !onANetwork(options.cards),
    wentOut,
  };
  writeMeta(ctx, KEY, result);
  return result;
}

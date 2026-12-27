import { readFile } from 'node:fs/promises';
import { getRelayConnection, relayCan, SamError, type Ctx, type RelayConnection } from '@sam/core';
import type { AppOptions } from './api.js';

/**
 * Which online features the business's relay can do. Asked without its key and without
 * anything about anyone: a relay answers "wrong key" at an address it knows, and "not found"
 * at one it does not know yet.
 */
const FEATURES: { name: string; path: string }[] = [
  { name: 'Website forms, tracking and texts', path: 'inbox' },
  { name: 'Website chat', path: 'chat' },
  { name: 'Files in the website chat', path: `chat/files/${'a'.repeat(16)}` },
  { name: 'Who is on your website now', path: 'live' },
  { name: 'Help centre', path: 'help' },
  { name: 'Booking pages', path: 'booking' },
  { name: 'Landing pages', path: 'pages' },
  { name: 'Pop-ups', path: 'popups' },
  { name: 'Surveys', path: 'surveys' },
  { name: 'Forms with rules and files', path: 'forms' },
  { name: 'Customer portal', path: 'portal' },
  { name: 'Files in the customer portal', path: `portal/files/${'a'.repeat(64)}` },
  { name: 'Quotes with choices online', path: 'quotes' },
  { name: 'Status page', path: 'status' },
  { name: 'Files shared by private link', path: `documents/${'a'.repeat(64)}` },
  { name: 'Documents to sign online', path: `signing/${'a'.repeat(64)}` },
  { name: 'Answers for customers’ own AI assistants', path: 'ai' },
  { name: 'Your own replies to webhooks', path: 'hooks/next' },
  { name: 'SAM on your phone and online AI apps', path: 'outside' },
];

/** Finer things the relay says about itself when the app sends it the forms. */
const SKILLS: [Parameters<typeof relayCan>[1], string][] = [
  ['files', 'Sending files with a website form'],
  ['pays', 'Paying with a website form'],
  ['cards', 'Business cards'],
  ['surveys', 'Your own surveys'],
  ['topics', 'Choosing email topics'],
  ['reviews', 'Reviews on your website'],
  ['helpers', 'Jobs for helpers from outside'],
];

export interface OnlineFeatures {
  connected: boolean;
  features: { name: string; ready: boolean }[];
}

async function known(c: RelayConnection, path: string, reach: typeof fetch): Promise<boolean> {
  const res = await reach(`${c.url}/v1/sites/${c.siteId}/${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  if (res.status === 401) return true;
  if (res.status === 404) return false;
  throw new SamError('CONFLICT', `Your relay answered ${String(res.status)}. Try again later.`);
}

export async function onlineFeatures(
  ctx: Ctx,
  reach: typeof fetch = fetch,
): Promise<OnlineFeatures> {
  const c = getRelayConnection(ctx);
  if (c === null) return { connected: false, features: [] };
  let features: OnlineFeatures['features'];
  try {
    features = await Promise.all(
      FEATURES.map(async (f) => ({ name: f.name, ready: await known(c, f.path, reach) })),
    );
  } catch (error) {
    if (error instanceof SamError) throw error;
    throw new SamError('CONFLICT', 'Your relay can’t be reached now. Try again later.', {
      cause: error,
    });
  }
  // Only a relay that has been sent the forms has said so; before that nothing is claimed.
  const said =
    ctx.db.prepare("SELECT 1 FROM workspace_meta WHERE key = 'relay_can'").get() !== undefined;
  return {
    connected: true,
    features: [
      ...features,
      ...(said ? SKILLS.map(([skill, name]) => ({ name, ready: relayCan(ctx, skill) })) : []),
    ],
  };
}

/** The relay's program that goes with this SAM, for the owner to put online themselves. */
export async function relayProgram(options: AppOptions): Promise<Buffer> {
  try {
    if (options.relayFile !== undefined) return await readFile(options.relayFile);
  } catch {
    // Said below.
  }
  throw new SamError('CONFLICT', 'The relay’s program is not in this copy of SAM');
}

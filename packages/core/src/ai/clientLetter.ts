import { z } from 'zod';
import { answersAlone, getAiAnswers } from '../channels/chatAnswers.js';
import { getTextAnswers } from '../channels/textAnswers.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getRelayConnection } from '../relay/relay.js';
import { businessDate, formatDate, needSettings } from '../revenue/documents.js';
import { wordsPdf, type Words } from '../revenue/wordsPdf.js';
import { readMeta, writeMeta } from '../util/meta.js';
import { aiStopped } from './aiSwitch.js';
import { reachSettings } from './reachSettings.js';
import { nothingLeaves } from './strictAi.js';

/**
 * One page for clients: how this business uses AI. Every sentence follows a setting, so the
 * letter can't say something that isn't so. Each time its words change it gets a new number.
 */
export interface ClientLetter {
  title: string;
  version: number;
  /** The day these words were first used. */
  since: string;
  parts: Words[];
}
const KEY = 'client_letter';
const savedSchema = z.array(z.object({ version: z.number(), at: z.string(), words: z.string() }));

const list = (things: string[]) =>
  things.length < 2 ? things.join('') : `${things.slice(0, -1).join(', ')} and ${things.at(-1) ?? ''}`; // prettier-ignore

/** AI companies and apps outside this computer that can read something, in words. */
function outside(ctx: Ctx): string[] {
  if (nothingLeaves(ctx)) return [];
  const reach = reachSettings(ctx);
  const names = (sql: string, ...v: unknown[]) =>
    ctx.db
      .prepare(sql)
      .pluck()
      .all(...v) as string[];
  const now = timestamp(ctx);
  const apps = [
    ...new Set([
      ...names('SELECT name FROM ai_connections WHERE revoked_at IS NULL ORDER BY name'),
      ...names('SELECT name FROM outside_ai_apps WHERE cut_off_at IS NULL AND ends_at > ? ORDER BY name', now),
    ]),
  ]; // prettier-ignore
  const connected = names('SELECT name FROM connected_apps ORDER BY name');
  return [
    ...(apps.length === 0
      ? []
      : [`Some of us also use another AI app that can read our customer records: ${list(apps)}.`]),
    ...(connected.length === 0
      ? []
      : [`Our AI can use these other programs, which then see what it asks them: ${list(connected)}.`]),
    ...(reach.web
      ? ['Our AI can look up facts on the web. Names, addresses and numbers of customers are taken out of the question first.']
      : []),
    ...(reach.slack ? ['People in our team can ask our AI questions in Slack, so Slack carries the answers.'] : []),
    ...(reach.texts ? ['People in our team can ask our AI questions by text, so the phone company carries the answers.'] : []),
  ]; // prettier-ignore
}

/** An automation that runs may send words of the AI without a person reading them first. */
const unread = (ctx: Ctx): boolean =>
  ctx.db
    .prepare(
      `SELECT 1 FROM workflows w JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_version
       WHERE w.status = 'active' AND instr(v.definition, '"aiReview":false') > 0 LIMIT 1`,
    )
    .get() !== undefined;

function words(ctx: Ctx): Words[] {
  const s = needSettings(ctx);
  const contact: Words[] = [
    { kind: 'heading', text: 'Questions' },
    {
      text: `You can ask us for a person instead of the AI, ask what we know about you, or ask us to correct or remove it. Write to ${s.replyTo ?? s.fromEmail}.`,
    },
  ];
  if (aiStopped(ctx) !== null) {
    return [{ text: `At ${s.businessName} we do not use AI at the moment.` }, ...contact];
  }
  const texts = getTextAnswers(ctx);
  const alone = [
    ...(answersAlone(getAiAnswers(ctx)) ? ['in the chat on our website'] : []),
    ...(texts.sms || texts.whatsapp ? ['when you text us'] : []),
    ...(unread(ctx) ? ['in some automatic messages'] : []),
  ];
  const out = outside(ctx);
  return [
    {
      text: `${s.businessName} uses AI to find things in our records, to write drafts and to sort messages. This page says what it does, where it runs and what you can ask of us.`,
    },
    { kind: 'heading', text: 'Who answers you' },
    {
      text:
        alone.length === 0
          ? 'The AI never answers you by itself. It can prepare an answer, and a person here reads it before it goes to you.'
          : `The AI can answer you by itself ${list(alone)}. Its answers in chats and texts say that they come from an AI, and you can ask for a person at any time. Everywhere else a person here reads an answer before it goes to you.`,
    },
    { kind: 'heading', text: 'Where the AI runs' },
    {
      text: `The AI runs on ${reachSettings(ctx).otherEngine && !nothingLeaves(ctx) ? 'computers of our own' : 'our own computer'}, and what it reads about you stays there.${out.length === 0 ? ' Nothing about you goes to an AI company.' : ''}`,
    },
    ...out.map((text) => ({ text })),
    { kind: 'heading', text: 'What does not run on our computer' },
    {
      text: `Email and texts travel through the companies that carry them, as always.${getRelayConnection(ctx) === null ? '' : ' Our online pages, such as bookings, forms and chat, pass through a small online service that hands them on to our computer.'}`,
    },
    { kind: 'heading', text: 'What we keep' },
    {
      text: 'Our program writes down what the AI did and who here agreed to it. If you want to know what it did with your details, ask us for that list.',
    },
    ...contact,
  ]; // prettier-ignore
}

const saved = (ctx: Ctx) => savedSchema.parse(readMeta(ctx, KEY) ?? []);

/** The letter as the settings are now. New words have the next number, even before it is kept. */
export function clientLetter(ctx: Ctx): ClientLetter {
  const parts = words(ctx);
  const last = saved(ctx).at(-1);
  const same = last?.words === JSON.stringify(parts);
  return {
    title: 'How we use AI',
    version: same ? last.version : (last?.version ?? 0) + 1,
    since: same ? last.at : timestamp(ctx),
    parts,
  };
}

/** Keeps the words that are given out now, with their number and date. */
export function keepClientLetter(ctx: Ctx): ClientLetter {
  const now = clientLetter(ctx);
  const before = saved(ctx);
  if (before.at(-1)?.version !== now.version) {
    writeMeta(ctx, KEY, [
      ...before,
      { version: now.version, at: now.since, words: JSON.stringify(now.parts) },
    ]);
  }
  return now;
}

/** The numbers given out so far, newest first. */
export const clientLetterVersions = (ctx: Ctx): { version: number; at: string }[] =>
  saved(ctx)
    .map(({ version, at }) => ({ version, at }))
    .reverse();

/** Which words a number had, for a client who asks about an older page. */
export function clientLetterPdf(ctx: Ctx, version?: number): { name: string; bytes: Buffer } {
  const now = keepClientLetter(ctx);
  const old = saved(ctx).find((l) => l.version === version);
  const letter =
    old === undefined ? now : { ...now, version: old.version, since: old.at, parts: JSON.parse(old.words) as Words[] }; // prettier-ignore
  return {
    name: `how-we-use-ai-${String(letter.version)}.pdf`,
    bytes: wordsPdf(`${letter.title}: ${needSettings(ctx).businessName}`, [
      ...letter.parts,
      { kind: 'note', text: letterNote(ctx, letter) },
    ]),
  };
}

export const letterNote = (ctx: Ctx, l: Pick<ClientLetter, 'version' | 'since'>): string =>
  `Version ${String(l.version)}, ${formatDate(businessDate(ctx, new Date(l.since)))}. SAM made this page from the settings that were on that day.`;

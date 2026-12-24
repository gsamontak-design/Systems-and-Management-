import type { Ctx } from '../crm/context.js';
import { countTopics } from '../util/countTopics.js';
import { getCallNote } from './callNotes.js';
import { phoneSettings } from './phoneSettings.js';

/** Plain counts from what was said in a call. No scores: SAM doesn't judge anyone. */
export interface CallNumbers {
  words: number;
  /** Sentences that end with a question mark in the text. */
  questions: number;
  topics: { topic: string; count: number }[];
  /** How long each side spoke; null for calls whose recording doesn't keep the sides apart. */
  ourSeconds: number | null;
  theirSeconds: number | null;
}

export const countQuestions = (text: string): number => (text.match(/[?？؟]+/g) ?? []).length;

function numbersOf(
  text: string,
  topics: string[],
): Pick<CallNumbers, 'words' | 'questions' | 'topics'> {
  return {
    words: text.split(/\s+/).filter((w) => w !== '').length,
    questions: countQuestions(text),
    topics: countTopics(text, topics),
  };
}

/** The numbers of one call, or null while it is not written down. */
export function callNumbers(ctx: Ctx, noteId: string): CallNumbers | null {
  const { transcript } = getCallNote(ctx, noteId);
  if (transcript === null || transcript === '') return null;
  const sides = ctx.db
    .prepare(
      'SELECT our_seconds AS ourSeconds, their_seconds AS theirSeconds FROM phone_calls WHERE note_id = ?',
    )
    .get(noteId) as { ourSeconds: number | null; theirSeconds: number | null } | undefined;
  return {
    ...numbersOf(transcript, phoneSettings(ctx).topics),
    ourSeconds: sides?.ourSeconds ?? null,
    theirSeconds: sides?.theirSeconds ?? null,
  };
}

export interface PersonNumbers extends CallNumbers {
  userId: string | null;
  name: string;
  /** Calls that are written down. */
  calls: number;
}

/** The same for each person on the team, over the calls they wrote down in the last days. */
export function callNumbersByPerson(ctx: Ctx, days = 30): PersonNumbers[] {
  const { topics } = phoneSettings(ctx);
  const from = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT n.created_by AS userId, u.name, n.transcript, p.our_seconds AS ours,
         p.their_seconds AS theirs
       FROM call_notes n LEFT JOIN users u ON u.id = n.created_by
         LEFT JOIN phone_calls p ON p.note_id = n.id
       WHERE n.kind = 'call' AND n.transcript IS NOT NULL AND n.happened_at >= ?
         AND n.id NOT IN (SELECT note_id FROM missed_calls WHERE note_id IS NOT NULL)
       ORDER BY n.happened_at DESC LIMIT 2000`,
    )
    .all(from) as {
    userId: string | null;
    name: string | null;
    transcript: string;
    ours: number | null;
    theirs: number | null;
  }[];
  const people = new Map<string | null, PersonNumbers>();
  for (const r of rows) {
    const p = people.get(r.userId) ?? {
      userId: r.userId,
      name: r.name ?? 'Someone',
      calls: 0,
      words: 0,
      questions: 0,
      topics: [],
      ourSeconds: null,
      theirSeconds: null,
    };
    const n = numbersOf(r.transcript, topics);
    p.calls++;
    p.words += n.words;
    p.questions += n.questions;
    for (const t of n.topics) {
      const known = p.topics.find((x) => x.topic === t.topic);
      if (known === undefined) p.topics.push(t);
      else known.count += t.count;
    }
    if (r.ours !== null && r.theirs !== null) {
      p.ourSeconds = (p.ourSeconds ?? 0) + r.ours;
      p.theirSeconds = (p.theirSeconds ?? 0) + r.theirs;
    }
    people.set(r.userId, p);
  }
  return [...people.values()]
    .map((p) => ({ ...p, topics: p.topics.sort((a, b) => b.count - a.count) }))
    .sort((a, b) => b.calls - a.calls);
}

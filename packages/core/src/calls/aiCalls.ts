import type { Workspace } from '../config/workspace.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { workspaceSecret } from '../security/secrets.js';
import { addCallNote } from './callNotes.js';
import { contactByNumber } from './missedCalls.js';
import { readKept } from './phoneSettings.js';

/**
 * Calls the AI took on the business's own Twilio number. Twilio turns what the caller says into
 * text and asks this app, through the relay, what to say back (ai/phoneTalk.ts decides that).
 */
export interface PhoneAi {
  /** Before anybody's phone rings, or only when nobody answers. */
  when: 'first' | 'nobody';
  /** The booking page whose free times it offers; null takes a message instead. */
  pageId: string | null;
  /** The most it may cost in a day, in US dollars, by SAM's own count. */
  money: number;
}
/** What one answer costs at Twilio, rounded up: about 30 seconds, listening and speaking. */
export const ANSWER_COSTS = 0.05;

export interface CallTurn {
  from: 'caller' | 'ai';
  text: string;
}
/** How the AI's part ended; null while it has not answered anything. */
export type AiCallOutcome = 'answered' | 'booked' | 'person' | 'message' | 'ended';
export interface AiCall {
  sid: string;
  contactId: string | null;
  number: string | null;
  startedAt: string;
  turns: CallTurn[];
  /** How often the AI spoke; stays when the words have moved to the note. */
  answers: number;
  /** Times the caller can choose from now, in the order of the keys. */
  offered: string[];
  /** The time they would like, for the team to confirm. */
  wish: string | null;
  outcome: AiCallOutcome | null;
  noteId: string | null;
  endedAt: string | null;
}

const SELECT = `SELECT sid, contact_id AS contactId, number, started_at AS startedAt, turns, answers,
  offered, wish, outcome, note_id AS noteId, ended_at AS endedAt FROM ai_calls`;
type Row = Omit<AiCall, 'turns' | 'offered'> & { turns: string; offered: string };
const fromRow = (r: Row): AiCall => ({
  ...r,
  turns: JSON.parse(r.turns) as CallTurn[],
  offered: JSON.parse(r.offered) as string[],
});

export function aiCall(ctx: Ctx, sid: string): AiCall | null {
  const row = ctx.db.prepare(`${SELECT} WHERE sid = ?`).get(sid) as Row | undefined;
  return row === undefined ? null : fromRow(row);
}
export const listAiCalls = (ctx: Ctx, limit = 50): AiCall[] =>
  (ctx.db.prepare(`${SELECT} ORDER BY started_at DESC, sid DESC LIMIT ?`).all(limit) as Row[]).map(
    fromRow,
  );

export function saveAiCall(ctx: Ctx, c: AiCall): void {
  ctx.db
    .prepare(
      `INSERT OR REPLACE INTO ai_calls (sid, contact_id, number, started_at, turns, answers, offered, wish, outcome, note_id, ended_at)
       VALUES (@sid, @contactId, @number, @startedAt, @turns, @answers, @offered, @wish, @outcome, @noteId, @endedAt)`,
    )
    .run({ ...c, turns: JSON.stringify(c.turns), offered: JSON.stringify(c.offered) });
}

/** What the AI's calls cost since midnight (UTC), by SAM's own count, in US dollars. */
export function aiCallsToday(ctx: Ctx): number {
  const n = ctx.db
    .prepare('SELECT coalesce(sum(answers), 0) FROM ai_calls WHERE started_at >= ?')
    .pluck()
    .get(timestamp(ctx).slice(0, 10)) as number;
  return n * ANSWER_COSTS;
}

/** What the owner chose, while the menu with it is in use; null when the AI takes no calls. */
export function phoneAi(ctx: Ctx): PhoneAi | null {
  const kept = readKept(ctx, 'phone_menu') as
    { menu: { ai?: PhoneAi }; live: object | null } | undefined;
  return kept?.live == null ? null : (kept.menu.ai ?? null);
}

/** The secret part of the address Twilio asks; whoever lacks it gets nothing. */
export const aiCallToken = (ctx: Ctx): string => workspaceSecret(ctx, 'phone_ai_secret');
/** Where Twilio asks what to say, or null without a relay. */
export function aiCallAddress(ctx: Ctx): string | null {
  const relay = getRelayConnection(ctx);
  return relay === null ? null : `${relayPublicBaseUrl(relay)}/call/${aiCallToken(ctx)}`;
}

/** Whether the team still has to do something: they asked for a person, or got no answer. */
export const needsTheTeam = (c: AiCall): boolean =>
  c.outcome === null || c.outcome === 'person' || c.outcome === 'message';

const words = (c: AiCall): string =>
  c.turns.map((t) => `${t.from === 'ai' ? 'AI assistant' : 'Caller'}: ${t.text}`).join('\n');

/** For the task to call them back: what they told the AI. */
export function aiCallDetails(c: AiCall): string | undefined {
  const said = c.turns.filter((t) => t.from === 'caller').map((t) => `“${t.text}”`);
  const lines = [
    ...(said.length === 0 ? [] : [`They told the AI assistant: ${said.join(' ')}`.slice(0, 2000)]),
    ...(c.wish === null ? [] : [`The time they would like: ${c.wish}. Nothing is booked yet.`]),
  ];
  return lines.length === 0 ? undefined : lines.join('\n');
}

/** Once the call is over: the words become a call note, on the person's timeline when known. */
export function finishAiCall(ctx: Ctx, workspace: Workspace | undefined, c: AiCall): void {
  if (c.endedAt !== null) return;
  ctx.db.transaction(() => {
    const contactId = c.contactId ?? (c.number === null ? null : contactByNumber(ctx, c.number));
    const note = c.turns.some((t) => t.from === 'caller')
      ? addCallNote(ctx, workspace, {
          kind: 'call',
          title: `Call taken by the AI assistant${contactId === null && c.number !== null ? `, from ${c.number}` : ''}`,
          transcript: words(c),
          contactId,
          happenedAt: c.startedAt,
        })
      : null;
    // The words are in the note from now on, and go when the note goes.
    saveAiCall(ctx, {
      ...c,
      contactId,
      turns: [],
      offered: [],
      noteId: note?.id ?? null,
      endedAt: timestamp(ctx),
    });
  })();
}

/** Notes of such calls that the AI has not summed up yet, newest first. */
export const aiCallsToRead = (ctx: Ctx): string[] =>
  ctx.db
    .prepare(
      `SELECT n.id FROM ai_calls a JOIN call_notes n ON n.id = a.note_id
       WHERE n.summary IS NULL ORDER BY a.started_at DESC LIMIT 20`,
    )
    .pluck()
    .all() as string[];

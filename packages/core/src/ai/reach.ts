import { asSeenBy } from '../security/sealed.js';
import type { Ctx } from '../crm/context.js';
import { suppressionReason } from '../channels/consent.js';
import type { SmsTransport } from '../channels/sms.js';
import type { ReachVia } from '../channels/teamTexts.js';
import { isSamError } from '../errors.js';
import { seenBy, seesPart } from '../team/access.js';
import { actorFor, can, getUser, type User } from '../team/users.js';
import type { ActionRegistry } from '../workflows/actions.js';
import { aiStopped } from './aiSwitch.js';
import type { ChatModel } from './model.js';
import { assertSameChange, queueChange } from './pending.js';
import { hidePrivate } from './private.js';
import { askLogged } from './questionLog.js';
import { reachSettings } from './reachSettings.js';
import { shortAnswer } from './shortAnswer.js';

/**
 * Answers what team members ask from their phone or in Slack (see channels/teamTexts.ts). The
 * AI sees only what that person may see, and what it wants to change waits inside SAM for
 * approval, whoever asked: a text's sender can be faked, and a phone can be lost.
 */
const MAX_TEXT = 300;
const MAX_SLACK = 900;
/** Answered in one go; the rest wait for the next turn. */
const PER_TURN = 5;

export interface ReachDeps {
  model: ChatModel | null;
  registry: ActionRegistry;
  sms: SmsTransport;
  /** Sends an answer in Slack so that only this person sees it; null while not connected. */
  slack: ((address: string, channel: string, text: string) => Promise<void>) | null;
}

interface Waiting {
  id: string;
  body: string;
  channel: string;
  via: ReachVia;
  address: string;
  userId: string;
}

async function answerFor(
  ctx: Ctx,
  user: User,
  via: ReachVia,
  question: string,
  deps: ReachDeps,
): Promise<string> {
  const { model, registry } = deps;
  if (model === null || aiStopped(ctx) !== null) {
    return 'The AI in SAM is off just now, so I can’t answer.';
  }
  const mine: Ctx = { ...ctx, actor: actorFor(user) };
  const prepared = await seenBy(mine, asSeenBy(ctx, user, 'ai'), async (c) => {
    const answer = await askLogged(c, mine, model, question, { registry });
    const changes = answer.changes.filter((change) => {
      try {
        if (seesPart(user)) assertSameChange(mine, c, registry, user, change);
        return true;
      } catch (error) {
        if (isSamError(error)) return false;
        throw error;
      }
    });
    return { reply: answer.reply, changes, asked: answer.changes.length };
  });
  let queued = 0;
  for (const { tool, args } of prepared.changes) {
    try {
      const requestedBy = via === 'text' ? 'a text from your phone' : 'a message in Slack';
      queueChange(mine, registry, { tool, args, requestedBy, user });
      queued += 1;
    } catch (error) {
      if (!isSamError(error)) throw error;
    }
  }
  const after =
    prepared.asked === 0
      ? ''
      : queued === 0
        ? ' Nothing was changed: do this one in SAM.'
        : ` Nothing has changed yet: approve ${queued === 1 ? 'it' : `${String(queued)} changes`} in SAM.`;
  const max = via === 'text' ? MAX_TEXT : MAX_SLACK;
  return shortAnswer(hidePrivate(ctx, prepared.reply), max - after.length) + after;
}

/** Answers the questions that wait, oldest first. Returns how many were answered. */
export async function answerReach(ctx: Ctx, deps: ReachDeps): Promise<number> {
  const waiting = ctx.db
    .prepare(
      `SELECT m.id, m.body, m.channel, p.via, p.address, p.user_id AS userId
       FROM reach_messages m JOIN reach_people p ON p.id = m.person_id
       WHERE m.status = 'waiting' ORDER BY m.created_at, m.id LIMIT ${String(PER_TURN)}`,
    )
    .all() as Waiting[];
  const settle = (id: string, status: 'answered' | 'left' | 'failed') =>
    ctx.db.prepare("UPDATE reach_messages SET status = ?, body = '' WHERE id = ?").run(status, id);
  /** Still confirmed and allowed: any of it can change while the AI thinks. */
  const mayAnswer = (m: Waiting) => {
    const on = reachSettings(ctx);
    return (
      (m.via === 'text' ? on.texts : on.slack && deps.slack !== null) &&
      ctx.db
        .prepare('SELECT 1 FROM reach_people WHERE user_id = ? AND via = ? AND address = ?')
        .get(m.userId, m.via, m.address) !== undefined &&
      getUser(ctx, m.userId).disabledAt === null &&
      (m.via === 'slack' ||
        suppressionReason(ctx, m.channel === 'whatsapp' ? 'whatsapp' : 'sms', m.address) === null)
    );
  };
  let done = 0;
  for (const m of waiting) {
    const user = getUser(ctx, m.userId);
    if (!mayAnswer(m) || !can(user, 'read')) {
      settle(m.id, 'left');
      continue;
    }
    let text: string;
    try {
      text = await answerFor(ctx, user, m.via, m.body, deps);
    } catch {
      // Why it went wrong is in the AI's log; a phone is no place for it.
      text = 'SAM could not answer this one. Try again, or ask in SAM.';
    }
    if (!mayAnswer(m)) {
      settle(m.id, 'left');
      continue;
    }
    // Noted before it is sent, so a stop in between never sends an answer twice.
    settle(m.id, 'answered');
    try {
      if (m.via === 'slack') await deps.slack?.(m.address, m.channel, text);
      else {
        await deps.sms.send({
          to: m.address,
          text,
          via: m.channel === 'whatsapp' ? 'whatsapp' : 'sms',
          messageId: m.id,
        });
      }
      done += 1;
    } catch (error) {
      settle(m.id, 'failed');
      throw error;
    }
  }
  return done;
}

/** Whether there is anything to answer. */
export const reachWaiting = (ctx: Ctx): boolean =>
  ctx.db.prepare("SELECT 1 FROM reach_messages WHERE status = 'waiting' LIMIT 1").get() !==
  undefined;

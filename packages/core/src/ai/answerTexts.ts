import { sealedFor } from '../security/sealed.js';
import { asksForPerson, handoverWords, saysThanks } from '../channels/chatAnswers.js';
import { suppressionReason } from '../channels/consent.js';
import { MAX_TEXT, sendSms, type SmsTransport } from '../channels/sms.js';
import {
  finishTextAnswer,
  getTextAnswers,
  handOverText,
  textAnswerCount,
  textHandover,
  waitingTexts,
  type TextAnswer,
  type TextHandover,
} from '../channels/textAnswers.js';
import { noteSentText, whatsappOpenUntil } from '../channels/textInbox.js';
import { conversationRow } from '../channels/teamInbox.js';
import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { isSamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { searchArticleVersions, teamLanguage } from '../service/articleVersions.js';
import { getSettings } from '../settings/settings.js';
import { guessLanguage } from '../util/languages.js';
import { aiStopped } from './aiSwitch.js';
import { answerInWords, type Written } from './answerChats.js';
import { noteUnsure } from './lessons.js';
import type { ChatModel } from './model.js';
import { mayAnswerAlone } from './topics.js';
import { soundsUpset, translateText, within } from './visitorTalk.js';

/**
 * Answers customers' texts and WhatsApp messages with the on-device AI, from the same articles
 * and with the same checks as the website chat. When it isn't sure, a person is asked for at
 * once: someone who texts can't see a list of articles or press a button. STOP never gets here
 * (channels/sms.ts deals with it first), and nothing goes to someone who opted out.
 */

/** Nobody waits on screen, but an answer should come while they still have the phone in hand. */
const LIMIT_MS = 120_000;
/** After this the moment has gone (SAM was closed): the team answers. */
const TOO_OLD = 24 * 3_600_000;

interface Message {
  id: string;
  kind: 'in' | 'out' | 'note';
  body: string;
}
const messagesOf = (ctx: Ctx, conversationId: string) =>
  ctx.db
    .prepare(
      "SELECT id, kind, body FROM mail_messages WHERE conversation_id = ? AND kind <> 'note' ORDER BY created_at, rowid",
    )
    .all(conversationId) as Message[];

/** Whether the AI should leave this one: it moved on, someone took over, or it may not write. */
function settled(ctx: Ctx, a: TextAnswer): boolean {
  const c = conversationRow(ctx, a.conversationId);
  const phone = c.contact_id === null ? null : getContact(ctx, c.contact_id).phone;
  const still = ctx.db
    .prepare("SELECT 1 FROM text_answers WHERE id = ? AND status = 'waiting'")
    .get(a.id);
  const messages = messagesOf(ctx, a.conversationId);
  return (
    still === undefined ||
    !(c.channel === 'sms' || c.channel === 'whatsapp') ||
    !getTextAnswers(ctx)[c.channel] ||
    aiStopped(ctx) !== null ||
    c.status !== 'open' ||
    c.ticket_id !== null ||
    phone === null ||
    suppressionReason(ctx, 'sms', phone) !== null ||
    suppressionReason(ctx, 'whatsapp', phone) !== null ||
    textHandover(ctx, a.conversationId) !== null ||
    (c.channel === 'whatsapp' && whatsappOpenUntil(ctx, c.id) === null) ||
    ctx.now().getTime() - Date.parse(a.createdAt) > TOO_OLD ||
    messages.slice(messages.findIndex((m) => m.id === a.messageId) + 1).length > 0
  );
}

async function write(
  ctx: Ctx,
  model: ChatModel,
  a: TextAnswer,
  asked: string,
  signal: AbortSignal,
): Promise<Written | null> {
  const mine = teamLanguage(ctx);
  const theirs = guessLanguage(asked) ?? mine;
  const all = messagesOf(ctx, a.conversationId);
  const at = all.findIndex((m) => m.id === a.messageId);
  return answerInWords(
    ctx,
    model,
    {
      question: theirs === mine ? asked : (await translateText(model, asked, mine, signal)).text,
      who: 'customers who text the phone number',
      before: all.slice(Math.max(0, at - 6), at).map((m) => ({
        from: m.kind === 'in' ? 'customer' : 'us',
        text: m.body.slice(0, 500),
      })),
    },
    { native: theirs === mine ? [] : searchArticleVersions(ctx, asked, 2), theirs },
    signal,
  );
}

/** Works through the texts waiting for the AI. */
export async function answerTexts(
  ctx: Ctx,
  model: ChatModel | null,
  transport: SmsTransport,
  options: { limitMs?: number } = {},
): Promise<{ answered: number; handedOver: number; left: number }> {
  const result = { answered: 0, handedOver: 0, left: 0 };
  let ai = model;
  let problem: unknown;
  for (const a of waitingTexts(ctx)) {
    if (
      settled(ctx, a) ||
      ai === null ||
      sealedFor(ctx, 'ai', { contactId: conversationRow(ctx, a.conversationId).contact_id })
    ) {
      finishTextAnswer(ctx, a.id, { status: 'skipped' });
      result.left++;
      continue;
    }
    const all = messagesOf(ctx, a.conversationId);
    // People often send two or three short texts in a row.
    const text = all
      .slice(all.findLastIndex((m) => m.kind === 'out') + 1)
      .map((m) => m.body)
      .join('\n')
      .slice(0, 1000);
    const language = guessLanguage(text) ?? teamLanguage(ctx);
    const send = async (words: string) => {
      const { contact_id: contactId, channel } = conversationRow(ctx, a.conversationId);
      const business = getSettings(ctx)?.businessName ?? 'our team';
      const first = textAnswerCount(ctx, a.conversationId) === 0;
      const sent = await sendSms(ctx, transport, {
        contactId: contactId ?? '',
        text: (first ? `AI assistant of ${business}: ${words}` : `AI: ${words}`).slice(0, MAX_TEXT),
        kind: 'transactional',
        via: channel === 'whatsapp' ? 'whatsapp' : 'sms',
        idempotencyKey: `ai-text:${a.id}`,
      });
      noteSentText(ctx, sent);
      return sent.status === 'sent';
    };
    const toPerson = async (why: TextHandover | 'topic') => {
      handOverText(ctx, a.conversationId, why === 'topic' ? 'unknown' : why);
      if (why === 'unknown') {
        noteUnsure(ctx, a.question);
        finishTextAnswer(ctx, a.id, { status: 'no_article' });
      }
      result.handedOver++;
      const { contact_id: contactId } = conversationRow(ctx, a.conversationId);
      const business = getSettings(ctx)?.businessName ?? 'the team';
      recordEvent(ctx, {
        type: 'team.notified',
        contactId: contactId ?? '',
        source: 'system',
        properties: { message: `${REASONS[why]} Answer it in the team inbox.` },
      });
      await send(handoverWords(language, business));
    };
    try {
      if (asksForPerson(text)) await toPerson('customer');
      else if (soundsUpset(text)) await toPerson('upset');
      else if (saysThanks(text)) finishTextAnswer(ctx, a.id, { status: 'skipped' });
      else if (textAnswerCount(ctx, a.conversationId) >= getTextAnswers(ctx).most) {
        await toPerson('limit');
      } else {
        const usable = ai;
        const written = await within(options.limitMs ?? LIMIT_MS, (signal) =>
          write(ctx, usable, a, text, signal),
        ).catch((error: unknown) => {
          if (!isSamError(error)) throw error;
          ai = null; // Slow or not running: the team answers, and nobody else has to wait for it.
          return undefined;
        });
        // Someone may have answered, or the customer wrote STOP, while it was thinking.
        if (written === undefined || settled(ctx, a)) {
          finishTextAnswer(ctx, a.id, { status: 'skipped' });
          result.left++;
        } else if (written === null || written.answer.includes('{{')) {
          await toPerson('unknown');
        } else if (!mayAnswerAlone(ctx, written.sources)) {
          await toPerson('topic');
        } else if (await send(written.answer)) {
          finishTextAnswer(ctx, a.id, {
            status: 'sent',
            answer: written.answer,
            sources: written.sources,
          });
          result.answered++;
        } else finishTextAnswer(ctx, a.id, { status: 'skipped' });
      }
    } catch (error) {
      if (!isSamError(error)) throw error;
      // The provider refused it. It stays unread in the inbox, so the team sees it.
      if (textHandover(ctx, a.conversationId) === null) {
        finishTextAnswer(ctx, a.id, { status: 'skipped' });
      }
      problem ??= error;
    }
  }
  if (problem !== undefined) throw problem as Error;
  return result;
}

const REASONS: Record<TextHandover | 'topic', string> = {
  topic: 'A customer texted about something you keep for people to answer.',
  customer: 'A customer who texted asks for a person.',
  upset: 'A customer who texted sounds unhappy, so the AI left it to you.',
  unknown: 'A customer texted a question your articles don’t answer.',
  limit: 'The AI reached its number of answers in a conversation by text.',
  team: 'Someone took over a conversation by text.',
};

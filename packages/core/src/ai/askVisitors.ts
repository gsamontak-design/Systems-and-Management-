import { chatMessages, getChat } from '../channels/chat.js';
import { chatAi, handOver, saysHello } from '../channels/chatAnswers.js';
import {
  askingWords,
  asksQuestions,
  countRepeat,
  currentQuestion,
  emailIn,
  finishQuestions,
  getChatQuestions,
  keepAnswer,
  keepEmail,
  startQuestions,
  stopQuestions,
  type ChatQuestion,
} from '../channels/chatQuestions.js';
import type { Ctx } from '../crm/context.js';
import { teamLanguage } from '../service/articleVersions.js';
import { getSettings } from '../settings/settings.js';
import { fitsAnswer } from '../util/fitsAnswer.js';
import { languageName } from '../util/languages.js';
import { asData } from './assistant.js';
import { tidyWriting } from './guard.js';
import type { ChatModel } from './model.js';
import { askJson, DATA_RULE, saysTooMuch, soundsUpset, translateText } from './visitorTalk.js';

/**
 * Leads a visitor through the owner's questions (channels/chatQuestions.ts). The AI decides
 * whether a message answers the question, and writes one friendly sentence before the next one.
 * It never sees a record, and the questions themselves are the owner's, word for word (or
 * translated): nothing a visitor writes can change what is asked or what counts as a good fit.
 */

/** How often the same question is asked again before SAM lets it go. */
const MOST_REPEATS = 2;

export interface Turn {
  /** The visitor asks something too: that is answered first. */
  asks: boolean;
  /** Makes the step and returns what to say, or '' for nothing. Run once, when it is still wanted. */
  say: () => string;
}

/** What comes next in the questions, or null when there are none in this chat. */
export async function visitorTurn(
  ctx: Ctx,
  model: ChatModel,
  chatId: string,
  signal: AbortSignal,
): Promise<Turn | null> {
  if (!asksQuestions(ctx, chatId)) return null;
  const text = lastWords(ctx, chatId);
  if (soundsUpset(text)) {
    return {
      asks: false,
      say: () => {
        handOver(ctx, chatId, 'ai');
        return '';
      },
    };
  }
  const mine = teamLanguage(ctx);
  const theirs = chatAi(ctx, chatId).language ?? mine;
  const words = askingWords(theirs);
  const inTheirs = async (q: ChatQuestion) => {
    if (theirs === mine) return q.ask;
    const t = await translateText(model, q.ask, theirs, signal);
    return t.exact ? t.text : q.ask;
  };
  const now = currentQuestion(ctx, chatId);
  if (now === null) {
    const [first] = getChatQuestions(ctx).questions;
    const ask = first === undefined ? '' : await inTheirs(first);
    return {
      asks: !saysHello(text),
      say: () => (startQuestions(ctx, chatId) ? `${words.intro}\n\n${ask}` : ''),
    };
  }
  /** The same question again, a few times at most. */
  const again = (ask: string, giveUp: () => string): Turn => ({
    asks: true,
    say: () => {
      if (now.repeats >= MOST_REPEATS) return giveUp();
      countRepeat(ctx, chatId);
      return `${words.again} ${ask}`;
    },
  });
  if (now.question === null) {
    const email = emailIn(text);
    const finish = () => finishQuestions(ctx, chatId, theirs);
    if (email === null && text.includes('?')) return again(words.email, finish);
    return {
      asks: false,
      say: () => {
        if (email !== null) keepEmail(ctx, chatId, email);
        return finish();
      },
    };
  }
  const read = await readAnswer(ctx, model, now.question, text, theirs, signal);
  if (read.kind === 'question') {
    return again(await inTheirs(now.question), () => {
      stopQuestions(ctx, chatId);
      return '';
    });
  }
  if (read.kind === 'stop') {
    return {
      asks: false,
      say: () => {
        stopQuestions(ctx, chatId);
        return words.stop;
      },
    };
  }
  const next = now.next === null ? null : await inTheirs(now.next);
  return {
    asks: read.kind === 'both',
    say: () => {
      keepAnswer(ctx, chatId, text, read.short);
      const then =
        next ??
        (getChat(ctx, chatId).contactId === null
          ? words.email
          : finishQuestions(ctx, chatId, theirs));
      return [read.lead, then].filter((t) => t !== '').join(' ');
    },
  };
}

/** Everything the visitor wrote since the last answer: people often send two short messages. */
function lastWords(ctx: Ctx, chatId: string): string {
  const messages = chatMessages(ctx, chatId);
  return messages
    .slice(messages.findLastIndex((m) => m.direction === 'out') + 1)
    .map((m) => m.text)
    .join('\n')
    .slice(0, 1000);
}

const KINDS = ['answer', 'question', 'both', 'stop'] as const;
interface Read {
  kind: (typeof KINDS)[number];
  short: string;
  lead: string;
}

async function readAnswer(
  ctx: Ctx,
  model: ChatModel,
  q: ChatQuestion,
  text: string,
  theirs: string,
  signal: AbortSignal,
): Promise<Read> {
  // A plain answer ("yes", "about 500") needs no AI, so the next question comes at once.
  if (
    q.rule !== 'any' &&
    text.length <= 60 &&
    !text.includes('?') &&
    fitsAnswer(q.rule, q.value, text) !== null &&
    (q.rule !== 'words' || fitsAnswer(q.rule, q.value, text) === true)
  ) {
    return { kind: 'answer', short: '', lead: '' };
  }
  const r = await askJson(
    model,
    [
      {
        role: 'system',
        content:
          `You help in the website chat of ${getSettings(ctx)?.businessName ?? 'a small business'}. ${DATA_RULE} ` +
          'The visitor was asked a question. Say what their message is: "answer" if it answers it in any way (also "I do not know"), ' +
          '"question" if they ask something instead, "both" if they answer and also ask something, "stop" if they do not want to be asked. ' +
          `short: their answer in a few words in ${languageName(teamLanguage(ctx))}, starting with yes or no for a yes/no question, with amounts as plain numbers. ` +
          `lead: one friendly sentence of at most 12 words in ${languageName(theirs)} about what they wrote. No question, no promise, no facts about the business.`,
      },
      { role: 'user', content: asData({ asked: q.ask, message: text }) },
    ],
    { kind: { enum: [...KINDS] }, short: { type: 'string' }, lead: { type: 'string' } },
    signal,
  );
  const kind = KINDS.find((k) => k === r.kind) ?? (text.includes('?') ? 'question' : 'answer');
  const lead = typeof r.lead === 'string' ? tidyWriting(r.lead, { plain: true }) : '';
  const fine =
    lead.length <= 140 && !/[?\n]/.test(lead) && saysTooMuch(lead, [text, q.ask], '') === null;
  return { kind, short: typeof r.short === 'string' ? r.short : '', lead: fine ? lead : '' };
}

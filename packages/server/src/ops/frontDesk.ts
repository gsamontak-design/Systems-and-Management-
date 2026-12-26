import {
  getChatQuestions,
  getSmsAccount,
  getTextAnswers,
  giveTextToAi,
  handOverText,
  markTextAnswerWrong,
  MOST_QUESTIONS,
  saveChatQuestions,
  saveTextAnswers,
  textAi,
  textAnswerResults,
} from '@sam/core';
import { as, bool, obj, optNum, str, type Operation } from '../opkit.js';

/** The AI at the front desk: its questions to website visitors, and its answers to texts. */
export const frontDeskOps: Record<string, Operation> = {
  chatQuestions: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => ({
      ...getChatQuestions(c),
      most: MOST_QUESTIONS,
      isOwner: user.role === 'owner',
    }),
  },
  saveChatQuestions: {
    permission: 'configure',
    run: (c, a, { user }) =>
      saveChatQuestions(c, as(obj(a, 'settings')), { isOwner: user.role === 'owner' }),
  },

  // ---- Texts and WhatsApp ----
  textAnswers: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user, options }) => {
      const account = getSmsAccount(c);
      return {
        ...getTextAnswers(c),
        connected: account !== null,
        hasWhatsapp: account?.whatsappFrom !== undefined,
        hasModel: options.model !== undefined && options.model !== null,
        isOwner: user.role === 'owner',
      };
    },
  },
  saveTextAnswers: {
    permission: 'configure',
    run: (c, a, { user }) =>
      saveTextAnswers(c, as(obj(a, 'settings')), { isOwner: user.role === 'owner' }),
  },
  textAnswerResults: {
    permission: 'read',
    reads: true,
    run: (c, a) => textAnswerResults(c, optNum(a, 'days') ?? 30),
  },
  /** What the AI did in one conversation of the team inbox. */
  textAi: { permission: 'read', reads: true, run: (c, a) => textAi(c, str(a, 'id')) },
  markTextAnswer: {
    permission: 'write',
    run: (c, a) => markTextAnswerWrong(c, str(a, 'id'), bool(a, 'wrong')),
  },
  takeOverText: {
    permission: 'write',
    run: (c, a) => {
      handOverText(c, str(a, 'id'), 'team');
      return { done: true };
    },
  },
  giveTextToAi: {
    permission: 'write',
    run: (c, a) => {
      giveTextToAi(c, str(a, 'id'));
      return { done: true };
    },
  },
};

import { z } from 'zod';
import {
  aiResults,
  articleVersions,
  chatExtras,
  deleteArticleVersion,
  dismissSuggestion,
  draftArticleVersion,
  getAiAnswers,
  giveBackToAi,
  handOver,
  LANGUAGES,
  languageName,
  liveVisitors,
  markAnswerWrong,
  publishChatAi,
  publishHelpCentre,
  readChatFile,
  saveAiAnswers,
  saveArticleVersion,
  saveTeamLanguage,
  searchByMeaning,
  sendChatFile,
  sendSuggestion,
  getAiAnswer,
  teamLanguage,
  translateChats,
  translateReply,
  type Ctx,
} from '@sam/core';
import {
  as,
  bool,
  checked,
  Download,
  goLive,
  modelOf,
  obj,
  optNum,
  optStr,
  str,
  workspaceOf,
  type Operation,
} from '../opkit.js';

const versionsOf = (c: Ctx, id: string) => ({
  teamLanguage: teamLanguage(c),
  versions: articleVersions(c, id),
});

/** AI answers for website visitors, files and translations in chat, and articles in more languages. */
export const answerOps: Record<string, Operation> = {
  aiAnswers: {
    permission: 'read',
    reads: true,
    run: (c, _a, { options, user }) => ({
      ...getAiAnswers(c),
      teamLanguage: teamLanguage(c),
      languages: LANGUAGES.map((code) => ({ code, name: languageName(code) })),
      hasModel: options.model !== undefined && options.model !== null,
      isOwner: user.role === 'owner',
    }),
  },
  saveAiAnswers: {
    permission: 'configure',
    run: async (c, a, { user }) => {
      const saved = c.db.transaction(() => {
        const language = optStr(a, 'teamLanguage');
        if (language !== undefined) saveTeamLanguage(c, language);
        return saveAiAnswers(c, as(obj(a, 'settings')), { isOwner: user.role === 'owner' });
      })();
      return { ...saved, live: await goLive(c, (x) => publishChatAi(x)) };
    },
  },
  aiAnswerResults: {
    permission: 'read',
    reads: true,
    run: (c, a) => aiResults(c, optNum(a, 'days') ?? 30),
  },

  // ---- One chat ----
  chatExtras: { permission: 'read', reads: true, run: (c, a) => chatExtras(c, str(a, 'id')) },
  sendAiSuggestion: {
    permission: 'write',
    run: (c, a) => sendSuggestion(c, str(a, 'id'), optStr(a, 'text')),
  },
  dismissAiSuggestion: {
    permission: 'write',
    run: (c, a) => {
      dismissSuggestion(c, str(a, 'id'));
      return getAiAnswer(c, str(a, 'id'));
    },
  },
  markAiAnswer: {
    permission: 'write',
    run: (c, a) => markAnswerWrong(c, str(a, 'id'), bool(a, 'wrong')),
  },
  takeOverChat: {
    permission: 'write',
    run: (c, a) => {
      handOver(c, str(a, 'id'), 'team');
      return { done: true };
    },
  },
  giveChatToAi: {
    permission: 'write',
    run: (c, a) => {
      giveBackToAi(c, str(a, 'id'));
      return { done: true };
    },
  },
  translateChat: {
    permission: 'write',
    run: async (c, a, { options }) => ({
      done: await translateChats(c, modelOf(options), str(a, 'id')),
    }),
  },
  translateChatReply: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) =>
      translateReply(
        c,
        modelOf(options),
        str(a, 'id'),
        checked(z.string().trim().min(1).max(2000), a.text, 'reply'),
      ),
  },
  sendChatFile: {
    permission: 'write',
    run: (c, a, { options }) =>
      sendChatFile(
        c,
        workspaceOf(options, 'Files can only be sent'),
        str(a, 'id'),
        as({ name: a.name, data: a.data }),
      ),
  },
  /** Sent as a download (never shown in the browser), not as JSON. */
  downloadChatFile: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const f = readChatFile(c, workspaceOf(options, 'Files can only be opened'), str(a, 'id'));
      return new Download(f.name, f.bytes);
    },
  },
  liveVisitors: { permission: 'read', reads: true, run: (c) => liveVisitors(c) },

  // ---- Help articles ----
  articlesByMeaning: {
    permission: 'read',
    reads: true,
    run: async (c, a, { options }) =>
      (await searchByMeaning(c, modelOf(options), str(a, 'search').slice(0, 500))).map(
        (m) => m.article,
      ),
  },
  articleVersions: { permission: 'read', reads: true, run: (c, a) => versionsOf(c, str(a, 'id')) },
  draftArticleVersion: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) =>
      draftArticleVersion(
        c,
        modelOf(options),
        str(a, 'id'),
        checked(z.enum(LANGUAGES), a.language, 'language'),
      ),
  },
  saveArticleVersion: {
    permission: 'write',
    run: async (c, a) => {
      saveArticleVersion(c, str(a, 'id'), as(obj(a, 'version')));
      return { live: await goLive(c, (x) => publishHelpCentre(x)) };
    },
  },
  deleteArticleVersion: {
    permission: 'write',
    run: async (c, a) => {
      deleteArticleVersion(c, str(a, 'id'), str(a, 'language'));
      return { live: await goLive(c, (x) => publishHelpCentre(x)) };
    },
  },
};

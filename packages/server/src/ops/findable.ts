import {
  addAiSearchQuestion,
  aiSearchView,
  checkSite,
  listSiteChecks,
  recordAiSearchAnswer,
  removeAiSearchAnswer,
  removeAiSearchQuestion,
} from '@sam/core';
import { as, bool, obj, str, type Operation } from '../opkit.js';

/** Being found: a check of the business's own website, and what AI services say about it. */
export const findableOps: Record<string, Operation> = {
  siteChecks: { permission: 'read', reads: true, run: (c) => listSiteChecks(c) },
  checkSite: {
    permission: 'write',
    run: (c, a, { options }) =>
      checkSite(
        c,
        { address: str(a, 'address'), own: bool(a, 'own') },
        options.fetch === undefined ? {} : { fetch: options.fetch },
      ),
  },
  aiSearch: { permission: 'read', reads: true, run: (c) => aiSearchView(c) },
  addAiSearchQuestion: {
    permission: 'write',
    run: (c, a) => addAiSearchQuestion(c, str(a, 'question')),
  },
  removeAiSearchQuestion: {
    permission: 'write',
    run: (c, a) => {
      removeAiSearchQuestion(c, str(a, 'id'));
    },
  },
  recordAiSearchAnswer: {
    permission: 'write',
    run: (c, a) => recordAiSearchAnswer(c, as(obj(a, 'answer'))),
  },
  removeAiSearchAnswer: {
    permission: 'write',
    run: (c, a) => {
      removeAiSearchAnswer(c, str(a, 'id'));
    },
  },
};

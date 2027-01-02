import {
  answerIdea,
  bringAi,
  clearUnsure,
  createArticle,
  deleteExample,
  endLesson,
  forgetCustomer,
  lessonIdeas,
  lessonsBackTo,
  listExamples,
  listLessons,
  saveLesson,
  takeAiAway,
  unsureTopics,
} from '@sam/core';
import { as, bool, obj, optStr, str, type Operation } from '../opkit.js';

/** What the AI learned from the team, what it was not sure about, and taking it along. */
export const learningOps: Record<string, Operation> = {
  aiLessons: {
    permission: 'configure',
    reads: true,
    run: (c) => ({
      ideas: lessonIdeas(c),
      lessons: listLessons(c),
      examples: listExamples(c),
      unsure: unsureTopics(c),
    }),
  },
  answerLessonIdea: {
    permission: 'configure',
    run: (c, a) => answerIdea(c, str(a, 'what'), bool(a, 'yes')),
  },
  saveAiLesson: {
    permission: 'configure',
    run: (c, a) => saveLesson(c, a.rule, optStr(a, 'id')),
  },
  deleteAiLesson: {
    permission: 'configure',
    run: (c, a) => {
      endLesson(c, str(a, 'id'));
    },
  },
  aiLessonsBackTo: { permission: 'configure', run: (c, a) => lessonsBackTo(c, a.day) },
  deleteAiExample: {
    permission: 'configure',
    run: (c, a) => {
      deleteExample(c, str(a, 'id'));
    },
  },
  forgetAiCustomer: {
    permission: 'configure',
    run: (c, a) => ({ forgotten: forgetCustomer(c, str(a, 'contactId')) }),
  },
  /** A draft article with the question as its title, for somebody who knows the answer. */
  articleForUnsure: {
    permission: 'configure',
    run: (c, a) =>
      c.db.transaction(() => {
        const article = createArticle(c, {
          title: str(a, 'question').slice(0, 200),
          body: 'Write the answer here, then publish.',
        });
        clearUnsure(c, as(a.ids));
        return article;
      })(),
  },
  clearAiUnsure: {
    permission: 'configure',
    run: (c, a) => {
      clearUnsure(c, as(a.ids));
    },
  },
  takeAiAway: {
    permission: 'configure',
    reads: true,
    run: (c, a) => takeAiAway(c, { examples: bool(a, 'examples') }),
  },
  bringAi: { permission: 'configure', run: (c, a) => bringAi(c, obj(a, 'file')) },
};

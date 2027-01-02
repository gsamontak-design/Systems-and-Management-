import {
  aiTopics,
  markRehearsal,
  rehearsal,
  retestRehearsal,
  saveAiTopics,
  startRehearsal,
  stopRehearsal,
} from '@sam/core';
import { modelOf, obj, str, type Operation } from '../opkit.js';

/** The AI answers past questions, next to what the team answered; nothing is sent. */
export const rehearsalOps: Record<string, Operation> = {
  rehearsal: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => rehearsal(c, options.model?.name ?? null),
  },
  startRehearsal: {
    permission: 'configure',
    run: (c, a, { options }) => startRehearsal(c, modelOf(options).name, a),
  },
  stopRehearsal: {
    permission: 'configure',
    run: (c) => {
      stopRehearsal(c);
    },
  },
  retestRehearsal: {
    permission: 'configure',
    run: (c, _a, { options }) => retestRehearsal(c, modelOf(options).name, { now: true }),
  },
  markRehearsal: {
    permission: 'configure',
    run: (c, a) => {
      markRehearsal(c, str(a, 'id'), a.mark);
    },
  },
  aiTopics: { permission: 'configure', reads: true, run: (c) => aiTopics(c) },
  saveAiTopics: {
    permission: 'configure',
    run: (c, a, { user }) => saveAiTopics(c, obj(a, 'topics'), { isOwner: user.role === 'owner' }),
  },
};

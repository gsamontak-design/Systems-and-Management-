import {
  deleteLogTarget,
  LOG_TOPICS,
  listLogTargets,
  restartLogTarget,
  saveLogTarget,
  testLogTarget,
} from '@sam/core';
import { as, obj, optStr, str, type Operation } from '../opkit.js';

/** Sending SAM's own log to an IT team's monitoring tool. */
export const logOps: Record<string, Operation> = {
  logTargets: {
    permission: 'configure',
    reads: true,
    run: (c) => ({ topics: LOG_TOPICS, targets: listLogTargets(c) }),
  },
  saveLogTarget: {
    permission: 'configure',
    run: (c, a) => saveLogTarget(c, as(obj(a, 'target')), optStr(a, 'id')),
  },
  deleteLogTarget: { permission: 'configure', run: (c, a) => deleteLogTarget(c, str(a, 'id')) },
  restartLogTarget: { permission: 'configure', run: (c, a) => restartLogTarget(c, str(a, 'id')) },
  testLogTarget: {
    permission: 'configure',
    run: (c, a, { options }) =>
      testLogTarget(c, str(a, 'id'), options.fetch === undefined ? {} : { fetch: options.fetch }),
  },
};

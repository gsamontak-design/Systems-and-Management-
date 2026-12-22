import { homedir } from 'node:os';
import {
  addKnowledgeDocument,
  addSampleData,
  awayBackupStatus,
  bringBackCopy,
  copyAwayNow,
  dailyActions,
  firstSteps,
  getRetention,
  listAwayCopies,
  macPdfReader,
  placesForCopies,
  previewRetention,
  proofOfChange,
  proveText,
  removeSampleData,
  sampleStatus,
  saveAwayBackup,
  saveRetention,
  setAsideAction,
  skipFirstStep,
  SamError,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import type { Practice } from '../practice.js';
import { as, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

function practiceOf(options: AppOptions): Practice {
  if (options.practice === undefined) {
    throw new SamError('CONFLICT', 'A practice copy can only be made in the running SAM app');
  }
  return options.practice;
}

/** First steps, help, files for the AI, safe copies, old data and the practice copy. */
export const startOps: Record<string, Operation> = {
  // ---- Home ----
  nextActions: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => dailyActions(c, user.id),
  },
  setAsideAction: {
    permission: 'read',
    run: (c, a, { user }) => {
      setAsideAction(c, user.id, { key: str(a, 'key'), days: as(a.days ?? null) });
    },
  },
  firstSteps: { permission: 'configure', reads: true, run: (c) => firstSteps(c) },
  skipFirstStep: { permission: 'configure', run: (c, a) => skipFirstStep(c, as(str(a, 'step'))) },
  sampleData: { permission: 'read', reads: true, run: (c) => sampleStatus(c) },
  addSampleData: { permission: 'configure', run: (c) => addSampleData(c) },
  removeSampleData: { permission: 'configure', run: (c) => removeSampleData(c) },

  // ---- What the AI wrote, and where it got it ----
  proof: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      a.text === undefined
        ? proofOfChange(c, str(a, 'tool'), obj(a, 'args'))
        : proveText(c, str(a, 'text'), optStr(a, 'contactId')),
  },
  addKnowledgeDocument: {
    permission: 'write',
    run: (c, a, { options }) =>
      addKnowledgeDocument(
        c,
        { name: str(a, 'name'), data: str(a, 'data'), audience: as(str(a, 'audience')) },
        options.readPdf ?? ((bytes) => macPdfReader(workspaceOf(options).path('data'))(bytes)),
      ),
  },

  // ---- Safe copies in another place (the whole business: the owner only) ----
  awayBackup: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => awayBackupStatus(c, workspaceOf(options)),
  },
  awayPlaces: { permission: 'manage_team', reads: true, run: () => placesForCopies(homedir()) },
  saveAwayBackup: {
    permission: 'manage_team',
    run: (c, a, { options }) =>
      saveAwayBackup(c, workspaceOf(options), a.copy === null ? null : as(obj(a, 'copy'))),
  },
  copyAwayNow: {
    permission: 'manage_team',
    run: (c, _a, { options }) => copyAwayNow(c, workspaceOf(options)),
  },
  awayCopies: {
    permission: 'manage_team',
    reads: true,
    run: (_c, a) => listAwayCopies(str(a, 'folder')),
  },
  bringBackCopy: {
    permission: 'manage_team',
    run: (_c, a, { options }) =>
      bringBackCopy(workspaceOf(options), {
        folder: str(a, 'folder'),
        name: str(a, 'name'),
        passphrase: optStr(a, 'passphrase'),
      }),
  },

  // ---- Old data ----
  retention: { permission: 'manage_team', reads: true, run: (c) => getRetention(c) },
  previewRetention: {
    permission: 'manage_team',
    reads: true,
    run: (c, a) => previewRetention(c, as(obj(a, 'rules'))),
  },
  saveRetention: {
    permission: 'manage_team',
    run: (c, a) => saveRetention(c, as(obj(a, 'rules'))),
  },

  // ---- The practice copy ----
  practice: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { options }) => options.practice?.status() ?? null,
  },
  startPractice: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => practiceOf(options).start(),
  },
  endPractice: {
    permission: 'manage_team',
    run: (_c, _a, { options }) => {
      practiceOf(options).end();
    },
  },
};

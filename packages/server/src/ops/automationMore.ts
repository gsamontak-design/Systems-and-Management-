import {
  addDiscordChannel,
  addLiveLink,
  discordInbox,
  listLiveLinks,
  removeDiscordBot,
  removeDiscordChannel,
  removeLiveLink,
  saveDiscordBot,
  switchLiveLink,
  addAppAccount,
  checksOn,
  compareWithReal,
  decideWorkflowCheck,
  deletePdfLayout,
  eventDetails,
  getWorkflowCheck,
  getWorkflowVersion,
  lastApprovedDefinition,
  listAppAccounts,
  listPdfLayouts,
  listWorkflows,
  moveToReal,
  previewPdfLayout,
  proposeFix,
  reviewAutomation,
  sumUpReview,
  removeAppAccount,
  requestWorkflowCheck,
  SamError,
  savePdfLayout,
  setAutomationChecks,
  waitingWorkflowChecks,
  type Ctx,
} from '@sam/core';
import type { AppOptions } from '../api.js';
import { as, bool, Download, modelOf, num, optStr, str, type Operation } from '../opkit.js';

/** The real SAM, from inside its practice copy; changes there are the person's own. */
function realSam(c: Ctx, options: AppOptions): Ctx {
  if (options.practiceOf === undefined) {
    throw new SamError('CONFLICT', 'This only works inside the practice copy');
  }
  return { ...options.practiceOf, actor: c.actor };
}

const net = (options: AppOptions) => (options.fetch === undefined ? {} : { fetch: options.fetch });

/** Building automations: what starts them, comparing, checking and moving them over. */
export const automationMoreOps: Record<string, Operation> = {
  eventDetails: {
    permission: 'read',
    reads: true,
    run: (c, a) => eventDetails(c, str(a, 'eventType')),
  },
  workflowVersion: {
    permission: 'read',
    reads: true,
    run: (c, a) => getWorkflowVersion(c, str(a, 'id'), num(a, 'version')),
  },

  /** Only a proposal: a person puts it in the step and saves it. */
  proposeFix: {
    permission: 'automate',
    reads: true,
    run: (c, a, { options, registry }) => proposeFix(c, modelOf(options), registry, str(a, 'id')),
  },

  /** What could be better though nothing failed: worked out by code, worded by the AI. */
  reviewAutomation: {
    permission: 'automate',
    reads: true,
    run: (c, a, { options, registry }) => ({
      ...reviewAutomation(c, registry, str(a, 'id')),
      hasModel: options.model !== undefined && options.model !== null,
    }),
  },
  sumUpReview: {
    permission: 'automate',
    reads: true,
    run: async (c, a, { options, registry }) => ({
      summary: await sumUpReview(c, modelOf(options), registry, str(a, 'id')),
    }),
  },

  // ---- A colleague looks at it before it runs ----
  workflowCheck: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => ({
      ...getWorkflowCheck(c, user, str(a, 'id')),
      before: lastApprovedDefinition(c, str(a, 'id')),
    }),
  },
  automationChecks: {
    permission: 'automate',
    reads: true,
    run: (c) => ({ on: checksOn(c), items: waitingWorkflowChecks(c) }),
  },
  setAutomationChecks: {
    permission: 'configure',
    run: (c, a) => setAutomationChecks(c, bool(a, 'on')),
  },
  requestWorkflowCheck: {
    permission: 'automate',
    run: (c, a, { user }) => requestWorkflowCheck(c, user, str(a, 'id'), optStr(a, 'note')),
  },
  decideWorkflowCheck: {
    permission: 'automate',
    run: (c, a, { user }) => {
      const answer = optStr(a, 'answer');
      return decideWorkflowCheck(c, user, str(a, 'id'), {
        version: num(a, 'version'),
        approved: bool(a, 'approved'),
        ...(answer === undefined ? {} : { answer }),
      });
    },
  },

  // ---- More accounts of one app ----
  /** Names only, so whoever builds an automation can choose between them. */
  appAccounts: { permission: 'automate', reads: true, run: (c) => listAppAccounts(c) },
  addAppAccount: {
    permission: 'configure',
    run: (c, a) => addAppAccount(c, as({ app: a.app, name: a.name, settings: a.settings })),
  },
  removeAppAccount: {
    permission: 'configure',
    run: (c, a) => {
      removeAppAccount(c, str(a, 'id'));
      return null;
    },
  },

  // ---- Discord messages and live links that start automations ----
  discordInbox: { permission: 'configure', reads: true, run: (c) => discordInbox(c) },
  saveDiscordBot: {
    permission: 'configure',
    run: (c, a, { options }) => saveDiscordBot(c, a.token, net(options)),
  },
  removeDiscordBot: { permission: 'configure', run: (c) => removeDiscordBot(c) },
  addDiscordChannel: {
    permission: 'configure',
    run: (c, a, { options }) => addDiscordChannel(c, str(a, 'channel'), net(options)),
  },
  removeDiscordChannel: {
    permission: 'configure',
    run: (c, a) => removeDiscordChannel(c, str(a, 'id')),
  },
  liveLinks: { permission: 'configure', reads: true, run: (c) => listLiveLinks(c) },
  addLiveLink: { permission: 'configure', run: (c, a) => addLiveLink(c, a.link) },
  switchLiveLink: {
    permission: 'configure',
    run: (c, a) => switchLiveLink(c, str(a, 'id'), bool(a, 'on')),
  },
  removeLiveLink: {
    permission: 'configure',
    run: (c, a) => {
      removeLiveLink(c, str(a, 'id'));
      return null;
    },
  },

  // ---- PDF layouts for "Make a PDF" ----
  pdfLayouts: { permission: 'automate', reads: true, run: (c) => listPdfLayouts(c) },
  savePdfLayout: {
    permission: 'automate',
    run: (c, a) => savePdfLayout(c, a.layout, optStr(a, 'id')),
  },
  deletePdfLayout: {
    permission: 'automate',
    run: (c, a) => {
      deletePdfLayout(c, str(a, 'id'));
      return null;
    },
  },
  previewPdfLayout: {
    permission: 'automate',
    reads: true,
    run: (c, a) => {
      const file = previewPdfLayout(c, a.layout);
      return new Download(file.name, file.bytes);
    },
  },

  // ---- From the practice copy to the real SAM ----
  practiceMoves: {
    permission: 'automate',
    reads: true,
    run: (c, _a, { options }) => {
      const real = realSam(c, options);
      return listWorkflows(c)
        .map((w) => compareWithReal(c, real, w.id))
        .filter((m) => m.state !== 'same');
    },
  },
  moveToReal: {
    permission: 'automate',
    run: (c, a, { options, registry }) =>
      moveToReal(c, realSam(c, options), registry, str(a, 'id'), {
        evenIfChanged: a.evenIfChanged === true,
      }),
  },
};

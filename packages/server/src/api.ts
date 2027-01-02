import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  actorFor,
  passkeyLogin,
  startPasskeyLogin,
  finishOwnLogin,
  ownLoginWays,
  startOwnLogin,
  activityCounts,
  addNote,
  logActivity,
  addObjectField,
  applyAgreed,
  askLogged,
  warmAssistant,
  attributeRevenue,
  audit,
  authenticateAt,
  loginFromOutside,
  builtInActions,
  can,
  changePassword,
  contactRecords,
  contactDeals,
  contactTimeline,
  createContact,
  createDashboard,
  createDeal,
  createFirstOwner,
  createRecord,
  createScoreRule,
  createTask,
  createTicket,
  createUser,
  createWorkflow,
  decideApproval,
  defineObject,
  deleteDashboard,
  deleteReport,
  deleteScoreRule,
  deleteWorkflow,
  duplicateWorkflow,
  exportWorkflow,
  feedStatus,
  importWorkflow,
  successRates,
  usedActions,
  workflowResults,
  draftChatReply,
  draftMailReply,
  draftEmail,
  draftTicketReply,
  forecast,
  getCompany,
  getContact,
  getDeal,
  getScore,
  getSettings,
  getTicket,
  getWorkflow,
  hottestLeads,
  listAudit,
  listContacts,
  listDashboards,
  listDeals,
  listEnrollments,
  createSocialPost,
  deleteSocialPost,
  draftSocialPost,
  getSocialPost,
  markPosted,
  marketingCalendar,
  updateSocialPost,
  listNotifications,
  markNotificationsSeen,
  contactRuns,
  stopEnrollment,
  getEnrollment,
  enrollmentSteps,
  isLimited,
  readAppKey,
  retryEnrollment,
  runWorkflowNow,
  listInvoices,
  listNotes,
  listObjects,
  listPendingApprovals,
  listPendingChanges,
  withSentences,
  listPipelines,
  listRecords,
  listReports,
  listScoreRules,
  listTasks,
  listTemplates,
  listTickets,
  listUsers,
  listWorkflows,
  login,
  confirmTwoStep,
  isSamError,
  resetTwoStep,
  setTwoStepRequired,
  startTwoStep,
  turnOffTwoStep,
  twoStepSetupNeeded,
  twoStepStatus,
  logout,
  moveDeal,
  zoneOf,
  getStage,
  nextBestActions,
  overview,
  previewWorkflow,
  readyMade,
  recipeSchema,
  recipeToWorkflow,
  recomputeScores,
  answerTicket,
  askForReport,
  numberAlerts,
  setNumberAlerts,
  reportFields,
  reportValues,
  runDashboard,
  runReport,
  saveReport,
  saveSettings,
  pipelineSummary,
  setContactArchived,
  setTaskDone,
  setUserDisabled,
  setWorkflowStatus,
  summarizeContact,
  ticketMessages,
  ticketSteps,
  linkedTickets,
  listChangeRequests,
  ticketCoverage,
  updateContact,
  updateDashboard,
  updateDeal,
  updateRecord,
  updateTicket,
  unseenOnTicket,
  majorProblemOf,
  ticketHint,
  updateUser,
  aiStopped,
  reachSettings,
  assertAiOn,
  noteDraft,
  noteSealedOpened,
  noteSent,
  noteUnsure,
  setNothingLeaves,
  updateWorkflow,
  listWorkflowVersions,
  restoreWorkflowVersion,
  getErrorAutomation,
  setErrorAutomation,
  ensureDefaultPipeline,
  enrollContact,
  enrollSegment,
  nextScheduledRun,
  KNOWN_EVENTS,
  MORE_EVENTS,
  SamError,
  WORKFLOW_STATUSES,
  type ActionRegistry,
  type AnswerDeps,
  type ChatModel,
  type Dns,
  type Ctx,
  type PdfReader,
  type Listener,
  type BarcodeReader,
  type Readers,
  type ScreenDoor,
  type Session,
  type User,
  type Workspace,
  type DraftKind,
  type ReplyDraft,
} from '@sam/core';
import type { Connections } from './connections.js';
import type { ReadFileVault } from './diskEncryption.js';
import {
  as,
  bool,
  checked,
  Download,
  modelOf,
  num,
  obj,
  optStr,
  str,
  type Args,
  type Operation,
} from './opkit.js';
import { mayUse, roleAllows, runFor } from './limited.js';
import { careOps } from './ops/care.js';
import { recordOps } from './ops/records.js';
import { crmOps } from './ops/crm.js';
import { aiDoorOps } from './ops/aiDoor.js';
import { findableOps } from './ops/findable.js';
import { marketingOps } from './ops/marketing.js';
import { websiteOps } from './ops/website.js';
import { adminOps } from './ops/admin.js';
import { moneyOps } from './ops/money.js';
import { gettingPaidOps } from './ops/gettingPaid.js';
import { moneyExtraOps } from './ops/moneyExtras.js';
import { signingOps } from './ops/signing.js';
import { salesOps } from './ops/sales.js';
import { serviceOps } from './ops/service.js';
import { checkSolving, supportOps } from './ops/support.js';
import { answerOps } from './ops/answers.js';
import { frontDeskOps } from './ops/frontDesk.js';
import { officeOps } from './ops/office.js';
import { portalOps } from './ops/portal.js';
import { yourDataOps } from './ops/yourData.js';
import { automationDataOps } from './ops/automationData.js';
import { businessOps } from './ops/business.js';
import { regularOps } from './ops/regulars.js';
import { emailOps } from './ops/email.js';
import { emailMarketingOps } from './ops/emailMarketing.js';
import { mailOps } from './ops/mail.js';
import { phoneOps } from './ops/phone.js';
import { partnerOps } from './ops/partners.js';
import { callOps } from './ops/calls.js';
import { workOps } from './ops/work.js';
import { safetyOps } from './ops/safety.js';
import { automationMoreOps } from './ops/automationMore.js';
import { stockPlaceOps } from './ops/stockPlaces.js';
import { agentOps, mcpDeps } from './ops/agents.js';
import { smallTeamOps } from './ops/smallTeams.js';
import { easeOps } from './ops/ease.js';
import { startOps } from './ops/start.js';
import { aiChatOps } from './ops/aiChat.js';
import { aiReachOps } from './ops/aiReach.js';
import { adOps } from './ops/ads.js';
import { companyOps } from './ops/companies.js';
import { textOps } from './ops/texts.js';
import { logOps } from './ops/logs.js';
import { rewardOps } from './ops/rewards.js';
import { addonOps } from './ops/addon.js';
import { connectableOps } from './ops/connectables.js';
import { moveOps } from './ops/moves.js';
import { packOps } from './ops/packs.js';
import { shopOps } from './ops/shops.js';
import { socialOps } from './ops/social.js';
import { ownAccountOps } from './ops/ownAccounts.js';
import { outsideOps } from './ops/outside.js';
import { updateOps } from './ops/updates.js';
import { trustOps } from './ops/trust.js';
import { learningOps } from './ops/learning.js';
import { nightOps } from './ops/night.js';
import type { NightWatch } from './nightWatch.js';
import { rehearsalOps } from './ops/rehearsal.js';
import type { StaysOnSwitches } from './staysOn.js';
import type { Updates } from './updates.js';
import type { Outside } from './outside.js';
import { assertNotOverwriting } from './overwrite.js';
import { NOT_IN_PRACTICE, type Practice } from './practice.js';
import { HttpError, parseJsonObject, sendInPieces, sendJson, sendRaw } from './http.js';

/**
 * The app's own API, used by SAM's screens. Each operation is a named, checked door into
 * SAM: it needs a signed-in user whose role allows it, and every change is written to the
 * activity log. Requests come as POST /api/<operation> with a JSON body.
 *
 * Browser safety: the session lives in an HttpOnly, SameSite=Strict cookie, and every request
 * must carry the X-SAM-Request header (which other websites cannot send) and, when the
 * browser gives one, an Origin matching this server.
 */
export interface AppOptions {
  /** The local AI, when it is set up. */
  model?: ChatModel | null;
  registry?: ActionRegistry;
  /** How answers reach customers by email and text (the business's own mailbox and Twilio). */
  channels?: AnswerDeps;
  /** The business's accounts and the local AI's setup (only in the running app). */
  connections?: Connections;
  /** How Stripe is reached (tests swap it). */
  fetch?: typeof fetch;
  /** How domain records are looked up (tests swap it). */
  dns?: Dns;
  /** The open workspace folder, for backups (only in the running app). */
  workspace?: Workspace;
  /** New versions of SAM (only in the running app). */
  updates?: Updates;
  /** Whether the Mac is free for night work (only in the running app). */
  night?: NightWatch;
  /** Opening at login and staying awake (only in the running app). */
  staysOn?: StaysOnSwitches;
  /** Which SAM this is, and where to ask for help (only in the running app). */
  about?: { version: string; build: string; support: string | null };
  /** Asks the Mac whether FileVault is on (only in the running app). */
  fileVault?: ReadFileVault;
  /** The key that locks the data file, when it is locked. */
  dataKey?: string;
  /** How an AI app outside SAM starts SAM's connector (only in the running app). */
  aiApp?: { node: string; script: string };
  /** Makes, opens and throws away the practice copy (only in the running app). */
  practice?: Practice;
  /** Set in the practice copy: the real SAM, whose sign-ins count. */
  practiceOf?: Ctx;
  /** How the words in a PDF are read (tests swap it). */
  readPdf?: PdfReader;
  /** How PDFs, photos and scans are read for receipts (tests swap it). */
  readers?: Readers;
  /** How a barcode in a photo is read (tests swap it). */
  readBarcode?: BarcodeReader;
  /** The relay's program that goes with this SAM (only in the running app). */
  relayFile?: string;
  /** Where the screens' files are; the browser add-on's are among them (only in the running app). */
  webDir?: string;
  /** The ways in from outside this computer (only in the running app). */
  outside?: Outside;
  /** Writes down recordings on this Mac (left out: this copy of SAM can't). */
  listener?: Listener;
}

const COOKIE = 'sam_session';
const OUTSIDE_COOKIE = '__Host-sam_outside';

/** Keeps the AI's draft, to learn from what is sent, and counts what it could not answer. */
function noted(c: Ctx, kind: DraftKind, id: string, r: ReplyDraft): ReplyDraft {
  noteDraft(c, kind, id, r.draft);
  if (r.unsure !== null) noteUnsure(c, r.unsure);
  return r;
}

const replySchema = z
  .object({
    body: z.string(),
    internal: z.boolean().optional(),
    status: z.enum(['open', 'pending', 'solved', 'closed']).optional(),
    /** The last message on the screen of whoever answers (null: none), to notice a newer one. */
    seen: z.string().nullable().optional(),
    /** Send it although somebody else wrote meanwhile. */
    anyway: z.boolean().optional(),
  })
  .strict();

const id = z.string().min(1).max(100);
const recordFilter = z
  .object({
    contactId: id.optional(),
    companyId: id.optional(),
    dealId: id.optional(),
    search: z.string().max(200).optional(),
    where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    linkedTo: id.optional(),
    relationId: id.optional(),
    includeArchived: z.boolean().optional(),
    limit: z.number().int().optional(),
    after: z.string().max(200).optional(),
  })
  .strict();
const pendingFilter = z
  .object({
    status: z.enum(['waiting', 'applied', 'declined', 'failed']).optional(),
    limit: z.number().int().optional(),
  })
  .strict();
const workflowFilter = z.object({ status: z.enum(WORKFLOW_STATUSES).optional() }).strict();
const hotInput = z
  .object({ limit: z.number().int().optional(), minScore: z.number().optional() })
  .strict();
const askInput = z
  .object({
    request: z.string().min(1).max(4000),
    history: z
      .array(
        z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(8000) }).strict(),
      )
      .max(40)
      .optional(),
  })
  .strict();
const emailInput = z
  .object({
    about: z.string().min(1).max(2000),
    contactId: id.optional(),
    tone: z.enum(['friendly', 'formal']).optional(),
  })
  .strict();
const changesInput = z
  .array(z.object({ tool: z.string().min(1).max(100), args: z.unknown() }).strict())
  .min(1)
  .max(20);

/** An action's settings as JSON Schema, so the canvas can show a form for them. */
function settingsSchema(params: z.ZodType): unknown {
  try {
    return z.toJSONSchema(params, { io: 'input', unrepresentable: 'any' });
  } catch {
    return { type: 'object' };
  }
}

const model = modelOf;

/** Who may use connected apps from the chat: as for approving an agent's request to one. */
const mayUseApps = (user: User) => can(user, 'send') && !isLimited(user);

function connections(options: AppOptions): Connections {
  if (options.connections === undefined) {
    throw new SamError('CONFLICT', 'Connections can only be set up in the SAM app');
  }
  return options.connections;
}

export const OPERATIONS: Record<string, Operation> = {
  ...crmOps,
  ...updateOps,
  ...careOps,
  ...recordOps,
  ...marketingOps,
  ...findableOps,
  ...aiDoorOps,
  ...textOps,
  ...rewardOps,
  ...shopOps,
  ...socialOps,
  ...ownAccountOps,
  ...moveOps,
  ...packOps,
  ...addonOps,
  ...connectableOps,
  ...websiteOps,
  ...serviceOps,
  ...supportOps,
  ...answerOps,
  ...frontDeskOps,
  ...officeOps,
  ...portalOps,
  ...yourDataOps,
  ...automationDataOps,
  ...automationMoreOps,
  ...emailOps,
  ...emailMarketingOps,
  ...mailOps,
  ...callOps,
  ...phoneOps,
  ...partnerOps,
  ...workOps,
  ...businessOps,
  ...regularOps,
  ...moneyOps,
  ...gettingPaidOps,
  ...moneyExtraOps,
  ...stockPlaceOps,
  ...signingOps,
  ...salesOps,
  ...adminOps,
  ...safetyOps,
  ...outsideOps,
  ...aiChatOps,
  ...aiReachOps,
  ...companyOps,
  ...adOps,
  ...agentOps,
  ...startOps,
  ...easeOps,
  ...smallTeamOps,
  ...logOps,
  ...trustOps,
  ...learningOps,
  ...nightOps,
  ...rehearsalOps,
  // ---- You and the business ----
  me: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { user }) => user,
  },
  overview: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      overview(
        c,
        as({
          ...(optStr(a, 'period') === undefined ? {} : { period: a.period }),
          ...(optStr(a, 'currency') === undefined ? {} : { currency: a.currency }),
        }),
      ),
  },
  settings: { permission: 'configure', reads: true, run: (c) => getSettings(c) },
  saveSettings: { permission: 'configure', run: (c, a) => saveSettings(c, as(obj(a, 'settings'))) },

  // ---- Contacts ----
  contacts: { permission: 'read', reads: true, run: (c, a) => listContacts(c, as(a)) },
  contact: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const contact = getContact(c, str(a, 'id'));
      return {
        contact,
        company: contact.companyId === null ? null : getCompany(c, contact.companyId),
        score: getScore(c, contact.id),
        nextSteps: nextBestActions(c, contact.id),
        notes: listNotes(c, { contactId: contact.id }),
        tasks: listTasks(c, { contactId: contact.id, limit: 50 }).items,
        deals: contactDeals(c, contact.id),
        tickets: listTickets(c, { contactId: contact.id, limit: 50 }).items,
        invoices: listInvoices(c, { contactId: contact.id }),
        records: contactRecords(c, contact.id),
      };
    },
  },
  timeline: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactTimeline(c, str(a, 'id'), as(obj(a, 'options'))),
  },
  createContact: { permission: 'write', run: (c, a) => createContact(c, as(obj(a, 'contact'))) },
  updateContact: {
    permission: 'write',
    run: (c, a) => updateContact(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  archiveContact: {
    permission: 'delete',
    run: (c, a) => setContactArchived(c, str(a, 'id'), bool(a, 'archived')),
  },
  addNote: { permission: 'write', run: (c, a) => addNote(c, as(obj(a, 'note'))) },
  logActivity: { permission: 'write', run: (c, a) => logActivity(c, as(obj(a, 'log'))) },
  activityCounts: {
    permission: 'read',
    reads: true,
    run: (c, a) => activityCounts(c, typeof a.days === 'number' ? a.days : 7),
  },

  // ---- Tasks ----
  tasks: { permission: 'read', reads: true, run: (c, a) => listTasks(c, as(a)) },
  createTask: { permission: 'write', run: (c, a) => createTask(c, as(obj(a, 'task'))) },
  setTaskDone: {
    permission: 'write',
    run: (c, a) => setTaskDone(c, str(a, 'id'), bool(a, 'done')),
  },

  // ---- Deals ----
  pipelines: {
    permission: 'read',
    reads: true,
    run: (c) => (listPipelines(c).length === 0 ? [ensureDefaultPipeline(c)] : listPipelines(c)),
  },
  deals: { permission: 'read', reads: true, run: (c, a) => listDeals(c, as(a)) },
  pipelineSummary: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const { pipelineId: _, ...filters } = a;
      return pipelineSummary(c, str(a, 'pipelineId'), as(filters));
    },
  },
  deal: { permission: 'read', reads: true, run: (c, a) => getDeal(c, str(a, 'id')) },
  createDeal: { permission: 'write', run: (c, a) => createDeal(c, as(obj(a, 'deal'))) },
  updateDeal: {
    permission: 'write',
    run: (c, a) => updateDeal(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  /** From the app a lost deal needs a reason (automations get "No reason given"). */
  moveDeal: {
    permission: 'write',
    run: (c, a) => {
      const id = str(a, 'id');
      const stageId = str(a, 'stageId');
      const given = optStr(a, 'reason')?.trim();
      const reason = given === '' ? undefined : given;
      const lost = getStage(c, stageId).outcome === 'lost';
      if (lost && reason === undefined && getDeal(c, id).stageId !== stageId) {
        throw new SamError('VALIDATION', 'Say why the deal was lost');
      }
      const competitor = optStr(a, 'competitor');
      return c.db.transaction(() => {
        if (competitor !== undefined) updateDeal(c, id, { competitor });
        return moveDeal(c, id, stageId, reason);
      })();
    },
  },

  // ---- Support ----
  tickets: { permission: 'read', reads: true, run: (c, a) => listTickets(c, as(a)) },
  ticket: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const t = getTicket(c, str(a, 'id'));
      return {
        ticket: t,
        messages: ticketMessages(c, t.id),
        steps: ticketSteps(c, t.id),
        /** Tickets reporting the same problem as this one, and the main ticket it reports to. */
        linked: linkedTickets(c, t.id),
        problem: t.problemId === null ? null : getTicket(c, t.problemId),
        /** Whether a service contract covers this customer. */
        coverage: ticketCoverage(c, t),
        changes: listChangeRequests(c, { ticketId: t.id }),
        /** Set while it is, or was, a major problem. */
        major: majorProblemOf(c, t.id),
        /** What the AI makes of the customer's last message. */
        hint: ticketHint(c, t.id),
      };
    },
  },
  createTicket: { permission: 'write', run: (c, a) => createTicket(c, as(obj(a, 'ticket'))) },
  updateTicket: {
    permission: 'write',
    run: (c, a, { user }) => {
      checkSolving(c, str(a, 'id'), obj(a, 'patch').status, user);
      return updateTicket(c, str(a, 'id'), as(obj(a, 'patch')));
    },
  },
  replyToTicket: {
    permission: 'write',
    run: async (c, a, { user, options }) => {
      const r = replySchema.safeParse(obj(a, 'reply'));
      if (!r.success) throw new SamError('VALIDATION', 'A reply needs a body');
      checkSolving(c, str(a, 'id'), r.data.status, user);
      if (r.data.seen !== undefined && r.data.internal !== true && r.data.anyway !== true) {
        const newer = unseenOnTicket(c, str(a, 'id'), r.data.seen, user.name);
        if (newer !== null) {
          throw new SamError('CONFLICT', `${newer} Nothing was sent. Look first, or send anyway.`);
        }
      }
      const sent = await answerTicket(
        c,
        str(a, 'id'),
        {
          body: r.data.body,
          author: user.name,
          ...(r.data.internal === undefined ? {} : { internal: r.data.internal }),
          ...(r.data.status === undefined ? {} : { status: r.data.status }),
        },
        {
          ...options.channels,
          social: options.fetch === undefined ? {} : { fetch: options.fetch },
        },
      );
      if (r.data.internal !== true) noteSent(c, 'ticket', str(a, 'id'), r.data.body);
      return sent;
    },
  },

  // ---- Insights ----
  report: {
    permission: 'read',
    reads: true,
    run: (c, a) => runReport(c, as(obj(a, 'definition'))),
  },
  reportFields: { permission: 'read', reads: true, run: (c) => reportFields(c) },
  reportValues: {
    permission: 'read',
    reads: true,
    run: (c, a) => reportValues(c, str(a, 'object'), str(a, 'field')),
  },
  askForReport: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => askForReport(c, modelOf(options), str(a, 'question')),
  },
  numberAlerts: { permission: 'read', reads: true, run: (c) => numberAlerts(c) },
  setNumberAlerts: {
    permission: 'configure',
    run: (c, a) => {
      setNumberAlerts(c, bool(a, 'on'));
      return null;
    },
  },
  reports: { permission: 'read', reads: true, run: (c) => listReports(c) },
  saveReport: {
    permission: 'write',
    run: (c, a) => saveReport(c, { name: str(a, 'name'), definition: as(obj(a, 'definition')) }),
  },
  deleteReport: {
    permission: 'delete',
    run: (c, a) => {
      deleteReport(c, str(a, 'id'));
      return null;
    },
  },
  dashboards: { permission: 'read', reads: true, run: (c) => listDashboards(c) },
  dashboard: {
    permission: 'read',
    reads: true,
    run: (c, a) => runDashboard(c, str(a, 'id'), optStr(a, 'currency')),
  },
  createDashboard: {
    permission: 'write',
    run: (c, a) => createDashboard(c, as(obj(a, 'dashboard'))),
  },
  updateDashboard: {
    permission: 'write',
    run: (c, a) => updateDashboard(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteDashboard: {
    permission: 'delete',
    run: (c, a) => {
      deleteDashboard(c, str(a, 'id'));
      return null;
    },
  },
  forecast: { permission: 'read', reads: true, run: (c, a) => forecast(c, as(a)) },
  attribution: { permission: 'read', reads: true, run: (c, a) => attributeRevenue(c, as(a)) },
  hotLeads: {
    permission: 'read',
    reads: true,
    run: (c, a) => hottestLeads(c, as(checked(hotInput, a, 'options'))),
  },
  scoreRules: { permission: 'read', reads: true, run: (c) => listScoreRules(c) },
  createScoreRule: {
    permission: 'configure',
    run: (c, a) => createScoreRule(c, as(obj(a, 'rule'))),
  },
  deleteScoreRule: {
    permission: 'configure',
    run: (c, a) => {
      deleteScoreRule(c, str(a, 'id'));
      return null;
    },
  },
  rescore: { permission: 'write', run: (c) => recomputeScores(c) },

  // ---- Custom records ----
  objects: { permission: 'read', reads: true, run: (c) => listObjects(c) },
  defineObject: { permission: 'configure', run: (c, a) => defineObject(c, as(obj(a, 'object'))) },
  addObjectField: {
    permission: 'configure',
    run: (c, a) => addObjectField(c, str(a, 'object'), as(obj(a, 'field'))),
  },
  records: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      listRecords(
        c,
        str(a, 'object'),
        as(checked(recordFilter, obj(a, 'filter'), 'record filter')),
      ),
  },
  createRecord: {
    permission: 'write',
    run: (c, a) => createRecord(c, str(a, 'object'), as(obj(a, 'record'))),
  },
  updateRecord: {
    permission: 'write',
    run: (c, a) => updateRecord(c, str(a, 'id'), as(obj(a, 'patch'))),
  },

  // ---- Automations ----
  workflows: {
    permission: 'read',
    reads: true,
    run: (c, a) => listWorkflows(c, checked(workflowFilter, a, 'workflow filter').status),
  },
  workflow: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const wf = getWorkflow(c, str(a, 'id'));
      return {
        workflow: wf,
        nextRun: wf.status === 'active' ? nextScheduledRun(c, wf.id) : null,
        feed: feedStatus(c, wf.id),
        enrollments: listEnrollments(c, { workflowId: wf.id })
          .slice(0, 100)
          .map((e) => {
            const p = getContact(c, e.contactId);
            const name = [p.firstName, p.lastName].filter((x) => x !== null).join(' ');
            return { ...e, contactName: name === '' ? (p.email ?? 'Someone') : name };
          }),
      };
    },
  },
  actions: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { registry }) =>
      registry.list().map((x) => ({
        name: x.name,
        label: x.label,
        description: x.description,
        settings: settingsSchema(x.params),
      })),
  },
  templates: { permission: 'read', reads: true, run: (c) => listTemplates(c) },
  createWorkflow: {
    permission: 'automate',
    run: (c, a, { registry }) =>
      createWorkflow(c, registry, { name: str(a, 'name'), definition: a.definition }),
  },
  updateWorkflow: {
    permission: 'automate',
    run: (c, a, { registry }) =>
      updateWorkflow(c, registry, str(a, 'id'), {
        ...(optStr(a, 'name') === undefined ? {} : { name: str(a, 'name') }),
        ...(a.definition === undefined ? {} : { definition: a.definition }),
      }),
  },
  setWorkflowStatus: {
    permission: 'automate',
    run: (c, a, { registry }) => setWorkflowStatus(c, registry, str(a, 'id'), as(str(a, 'status'))),
  },
  deleteWorkflow: {
    permission: 'automate',
    run: (c, a) => {
      deleteWorkflow(c, str(a, 'id'));
      return null;
    },
  },
  duplicateWorkflow: {
    permission: 'automate',
    run: (c, a, { registry }) => duplicateWorkflow(c, registry, str(a, 'id')),
  },
  exportWorkflow: {
    permission: 'automate',
    run: (c, a, { registry }) => exportWorkflow(c, registry, str(a, 'id')),
  },
  importWorkflow: {
    permission: 'automate',
    run: (c, a, { registry }) => importWorkflow(c, registry, str(a, 'text')),
  },
  workflowResults: {
    permission: 'read',
    reads: true,
    run: (c, a) => workflowResults(c, str(a, 'id')),
  },
  automationRates: { permission: 'read', reads: true, run: (c) => successRates(c) },
  previewWorkflow: {
    permission: 'read',
    reads: true,
    run: (c, a, { registry }) =>
      previewWorkflow(c, registry, a.definition, str(a, 'contactId'), as(obj(a, 'options'))),
  },
  recipeToWorkflow: {
    permission: 'read',
    reads: true,
    run: (c, a, { registry }) =>
      recipeToWorkflow(c, checked(recipeSchema, a.recipe, 'recipe'), registry),
  },
  contactRuns: {
    permission: 'read',
    reads: true,
    run: (c, a) => contactRuns(c, str(a, 'contactId')),
  },
  stopRun: { permission: 'write', run: (c, a) => stopEnrollment(c, str(a, 'id')) },
  readyMade: {
    permission: 'read',
    reads: true,
    run: (c, _a, { registry }) => readyMade(c, registry),
  },
  workflowNeeds: {
    permission: 'read',
    reads: true,
    run: (c, a, { registry }) => {
      const nodes = obj(a, 'definition').nodes;
      const names = (Array.isArray(nodes) ? (nodes as unknown[]) : []).flatMap((n) => {
        const node = n as { action?: unknown; params?: unknown } | null;
        return typeof node?.action === 'string' ? usedActions(node.action, node.params) : [];
      });
      return registry.needsFor(c, names);
    },
  },
  events: { permission: 'read', reads: true, run: () => [...KNOWN_EVENTS, ...MORE_EVENTS] },
  enroll: {
    permission: 'write',
    run: (c, a, { user }) => {
      const sendAs = optStr(a, 'sendAs') ?? null;
      if (sendAs !== null && sendAs !== user.id && !can(user, 'configure')) {
        throw new SamError(
          'FORBIDDEN',
          'Only people who may change settings can send in someone else’s name',
        );
      }
      return enrollContact(c, str(a, 'workflowId'), str(a, 'contactId'), {
        sendAs,
        ...(a.cc === undefined ? {} : { cc: as(a.cc) }),
      });
    },
  },
  runWorkflow: {
    permission: 'write',
    run: (c, a, { registry }) =>
      runWorkflowNow(c, registry, str(a, 'workflowId'), str(a, 'contactId')),
  },
  enrollList: {
    permission: 'write',
    run: (c, a) => enrollSegment(c, str(a, 'workflowId'), str(a, 'segmentId')),
  },
  enrollment: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const run = getEnrollment(c, str(a, 'id'));
      return { enrollment: run, steps: enrollmentSteps(c, run.id) };
    },
  },
  retryEnrollment: { permission: 'automate', run: (c, a) => retryEnrollment(c, str(a, 'id')) },
  workflowVersions: {
    permission: 'read',
    reads: true,
    run: (c, a) => listWorkflowVersions(c, str(a, 'id')),
  },
  restoreWorkflowVersion: {
    permission: 'automate',
    run: (c, a, { registry }) =>
      restoreWorkflowVersion(c, registry, str(a, 'id'), num(a, 'version')),
  },
  errorAutomation: { permission: 'read', reads: true, run: (c) => getErrorAutomation(c) },
  setErrorAutomation: {
    permission: 'automate',
    run: (c, a) => {
      const id = optStr(a, 'workflowId');
      return setErrorAutomation(c, id === undefined || id === '' ? null : id);
    },
  },
  approvals: { permission: 'read', reads: true, run: (c) => listPendingApprovals(c) },
  decideApproval: {
    permission: 'automate',
    run: (c, a) =>
      decideApproval(c, str(a, 'enrollmentId'), bool(a, 'approved'), optStr(a, 'note')),
  },

  // ---- The AI ----
  ask: {
    permission: 'read',
    reads: true,
    run: (c, a, { user, options, registry, origin, whole, progress, signal }) => {
      const v = checked(askInput, a, 'question');
      return askLogged(c, whole ?? c, model(options), v.request, {
        registry,
        // Only on SAM's own screens, for people who may send things out and see every record.
        ...(origin !== undefined && mayUseApps(user) ? { apps: mcpDeps(options) } : {}),
        ...(v.history === undefined ? {} : { history: v.history }),
        ...(progress === undefined ? {} : { onProgress: progress }),
        ...(signal === undefined ? {} : { signal }),
      });
    },
  },
  aiWarm: {
    permission: 'read',
    reads: true,
    // Started when a chat opens; the answer does not wait for it, and problems show on asking.
    run: (c, _a, { user, options, registry }) => {
      if (
        options.model === undefined ||
        options.model === null ||
        aiStopped(c) !== null ||
        reachSettings(c).light
      ) {
        return { warming: false };
      }
      void warmAssistant(c, options.model, { registry, apps: mayUseApps(user) }).catch(
        () => undefined,
      );
      return { warming: true };
    },
  },
  applyChanges: {
    permission: 'write',
    run: (c, a, { user, options, registry }) => {
      const changes = checked(changesInput, a.changes, 'changes');
      if (changes.some((x) => x.tool === 'draft_workflow') && !can(user, 'automate')) {
        throw new SamError(
          'FORBIDDEN',
          `${user.name} (${user.roleName}) may not create automations`,
        );
      }
      if (changes.some((x) => readAppKey(x.tool) !== null) && !mayUseApps(user)) {
        throw new SamError('FORBIDDEN', `${user.name} may not send things to other apps`);
      }
      return applyAgreed(c, changes, mcpDeps(options), { registry });
    },
  },
  draftTicketReply: {
    permission: 'read',
    reads: true,
    run: async (c, a, { options, whole }) =>
      noted(
        whole ?? c,
        'ticket',
        str(a, 'id'),
        await draftTicketReply(c, model(options), str(a, 'id')),
      ),
  },
  draftChatReply: {
    permission: 'read',
    reads: true,
    run: async (c, a, { options, whole }) =>
      noted(
        whole ?? c,
        'chat',
        str(a, 'id'),
        await draftChatReply(c, model(options), str(a, 'id')),
      ),
  },
  draftMailReply: {
    permission: 'read',
    reads: true,
    run: async (c, a, { options, whole }) =>
      noted(
        whole ?? c,
        'mail',
        str(a, 'id'),
        await draftMailReply(c, model(options), str(a, 'id')),
      ),
  },
  summarizeContact: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => summarizeContact(c, model(options), str(a, 'id')),
  },
  draftEmail: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) =>
      draftEmail(c, model(options), as(checked(emailInput, obj(a, 'input'), 'email request'))),
  },
  draftSocialPost: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) =>
      draftSocialPost(c, model(options), { about: str(a, 'about'), channel: str(a, 'channel') }),
  },
  marketingCalendar: {
    permission: 'read',
    reads: true,
    run: (c, a) => marketingCalendar(c, str(a, 'from'), str(a, 'to')),
  },
  socialPost: { permission: 'read', reads: true, run: (c, a) => getSocialPost(c, str(a, 'id')) },
  createSocialPost: {
    permission: 'write',
    run: (c, a) => createSocialPost(c, as(obj(a, 'post'))),
  },
  updateSocialPost: {
    permission: 'write',
    run: (c, a) => updateSocialPost(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  markPosted: { permission: 'write', run: (c, a) => markPosted(c, str(a, 'id')) },
  deleteSocialPost: {
    permission: 'write',
    run: (c, a) => {
      deleteSocialPost(c, str(a, 'id'));
    },
  },
  pendingChanges: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const page = listPendingChanges(c, as(checked(pendingFilter, a, 'filter')));
      return { ...page, items: withSentences(c, page.items) };
    },
  },

  // ---- Team ----
  users: { permission: 'manage_team', reads: true, run: (c) => listUsers(c) },
  createUser: { permission: 'manage_team', run: (c, a) => createUser(c, as(obj(a, 'user'))) },
  updateUser: {
    permission: 'manage_team',
    run: (c, a) => updateUser(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  disableUser: {
    permission: 'manage_team',
    run: (c, a) => setUserDisabled(c, str(a, 'id'), bool(a, 'disabled')),
  },
  changePassword: {
    permission: 'read',
    run: (c, a, { user }) => {
      const id = optStr(a, 'id') ?? user.id;
      changePassword(c, id, {
        newPassword: str(a, 'newPassword'),
        ...(optStr(a, 'currentPassword') === undefined
          ? {}
          : { currentPassword: str(a, 'currentPassword') }),
      });
      return null;
    },
  },
  // ---- Two-step sign-in (each person for themselves; the owner can reset or require it) ----
  twoStepStatus: {
    permission: 'read',
    reads: true,
    run: (c, _a, { user }) => twoStepStatus(c, user.id),
  },
  startTwoStep: { permission: 'read', run: (c, _a, { user }) => startTwoStep(c, user.id) },
  confirmTwoStep: {
    permission: 'read',
    run: (c, a, { user }) => confirmTwoStep(c, user.id, str(a, 'code')),
  },
  turnOffTwoStep: {
    permission: 'read',
    run: (c, a, { user }) => {
      const code = optStr(a, 'code');
      const password = optStr(a, 'password');
      return turnOffTwoStep(c, user.id, {
        ...(code === undefined ? {} : { code }),
        ...(password === undefined ? {} : { password }),
      });
    },
  },
  resetTwoStep: { permission: 'manage_team', run: (c, a) => resetTwoStep(c, str(a, 'id')) },
  setTwoStepRequired: {
    permission: 'manage_team',
    run: (c, a) => setTwoStepRequired(c, bool(a, 'required')),
  },
  // ---- Connections and the local AI ----
  connections: {
    permission: 'configure',
    reads: true,
    run: (c, _a, { options }) => connections(options).status(c),
  },
  saveMailbox: {
    permission: 'configure',
    run: (c, a, { options }) =>
      connections(options).saveMailbox(c, obj(a, 'mailbox'), optStr(a, 'id')),
  },
  addMailbox: {
    permission: 'configure',
    run: (c, a, { options }) =>
      connections(options).addMailbox(c, obj(a, 'mailbox'), as(obj(a, 'about'))),
  },
  addMailService: {
    permission: 'configure',
    run: (c, a, { options }) => connections(options).addMailService(c, obj(a, 'service')),
  },
  removeMailbox: {
    permission: 'configure',
    run: (c, a, { options }) => {
      connections(options).removeMailbox(c, optStr(a, 'id'));
    },
  },
  setNewMailContacts: {
    permission: 'configure',
    run: (c, a, { options }) =>
      connections(options).setNewMailContacts(c, bool(a, 'on'), optStr(a, 'id')),
  },
  saveTexts: {
    permission: 'configure',
    run: (c, a, { options }) => connections(options).saveTexts(c, obj(a, 'account')),
  },
  saveStripe: {
    permission: 'configure',
    run: (c, a, { options }) => connections(options).saveStripe(c, obj(a, 'account')),
  },
  aiStatus: {
    permission: 'read',
    reads: true,
    run: (_c, _a, { options }) => connections(options).aiStatus(),
  },
  aiDownload: {
    permission: 'configure',
    run: (c, _a, { options }) => {
      assertAiOn(c);
      return connections(options).aiDownload();
    },
  },

  activity: { permission: 'configure', reads: true, run: (c, a) => listAudit(c, as(a)) },
  notifications: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) =>
      listNotifications(c, user.id, typeof a.limit === 'number' ? a.limit : 50),
  },
  seenNotifications: {
    permission: 'read',
    run: (c, _a, { user }) => {
      markNotificationsSeen(c, user.id);
    },
  },
};

/** The operations a role may use (the screens hide the rest). */
export function operationsFor(user: User): string[] {
  return Object.entries(OPERATIONS)
    .filter(([name, op]) => mayUse(user, name, op))
    .map(([name]) => name)
    .sort();
}

function cookieToken(req: IncomingMessage, name = COOKIE): string | undefined {
  const header = req.headers.cookie ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** From another computer the cookie has a name of its own, and only travels encrypted. */
function sessionCookie(token: string, maxAgeSeconds: number, outside = false): string {
  return `${outside ? OUTSIDE_COOKIE : COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${String(maxAgeSeconds)}${outside ? '; Secure' : ''}`;
}

/** Refuses requests a web page on another site could have made. */
function checkBrowserSafety(req: IncomingMessage, outside: boolean): void {
  if (req.headers['x-sam-request'] !== '1') {
    throw new HttpError(403, 'Missing X-SAM-Request header');
  }
  const origin = req.headers.origin;
  // Every browser says where such a request comes from; one that doesn't isn't let in from outside.
  if (outside && origin !== `https://${req.headers.host ?? ''}`) {
    throw new HttpError(403, 'Requests must come from SAM itself');
  }
  if (origin !== undefined) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      throw new HttpError(403, 'Bad origin');
    }
    if (host !== req.headers.host) throw new HttpError(403, 'Requests must come from SAM itself');
  }
}

/** What someone may still do when the business requires two-step sign-in and they lack it. */
const SETUP_OPS = new Set([
  'me',
  'twoStepStatus',
  'startTwoStep',
  'confirmTwoStep',
  'changePassword',
]);

const SECRET_KEYS =
  /pass(?:word|phrase)|token|secret|key|confirmation|^web(?:hook|App)Url$|^authorization$|^firstMessage$/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      SECRET_KEYS.test(k)
        ? '[hidden]'
        : k === 'data' && typeof v === 'string'
          ? '[file contents]'
          : k === 'transcript' && typeof v === 'string'
            ? '[what was said]'
            : redact(v, depth + 1),
    ]),
  );
}

/** Throws unless this person may use this operation. */
export function allowedOperation(
  ctx: Ctx,
  user: User,
  name: string,
  options: AppOptions,
): Operation {
  if (options.practiceOf !== undefined && NOT_IN_PRACTICE.has(name)) {
    throw new SamError('CONFLICT', 'This is a practice copy. Do that in the real SAM.');
  }
  const op = Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : undefined;
  if (op === undefined) throw new HttpError(404, `No operation called ${name}`);
  if (!roleAllows(user, name, op)) {
    throw new SamError('FORBIDDEN', `${user.name} (${user.roleName}) is not allowed to do that`);
  }
  if (!SETUP_OPS.has(name) && twoStepSetupNeeded(options.practiceOf ?? ctx, user)) {
    throw new SamError(
      'FORBIDDEN',
      'Your business asks everyone to use two-step sign-in. Set it up first, under Your sign-in.',
    );
  }
  return op;
}

/** Runs an operation as `user`, with everything the screens' own way checks and writes down. */
export async function performOperation(
  ctx: Ctx,
  user: User,
  name: string,
  args: Args,
  options: AppOptions,
  more: { origin?: string } = {},
): Promise<unknown> {
  const op = allowedOperation(ctx, user, name, options);
  const registry = options.registry ?? builtInActions();
  const acting: Ctx = { ...ctx, actor: actorFor(user) };
  // `was` is only for the check of who changed what, not part of the change.
  const { was: _, ...change } = args;
  const result = await runFor(acting, user, name, op, change, registry, (c, a) => {
    assertNotOverwriting(c, user, name, args);
    return op.run(c, a, { user, options, registry, ...more, whole: acting });
  });
  if (name === 'contact' || name === 'company' || name === 'project') {
    noteSealedOpened(acting, name, String(args.id));
  }
  if (op.reads !== true) {
    audit(acting, {
      action: `app.${name}`,
      summary: `${user.name} used ${name}`,
      details: { args: redact(change) },
    });
  }
  return result;
}

/** How a request came in: by this computer itself, or through a door the owner opened. */
export interface CameBy {
  door: 'here' | ScreenDoor;
  address: string;
}

/** Whether a request from outside carries a sign-in that works. */
export function signedInAt(ctx: Ctx, req: IncomingMessage, door: CameBy['door']): boolean {
  try {
    authenticateAt(ctx, cookieToken(req, OUTSIDE_COOKIE), door);
    return true;
  } catch {
    return false;
  }
}

/**
 * What stays with SAM's own computer: opening ways in, making keys, and taking all the data out
 * or putting other data in its place.
 */
const ONLY_HERE = new Set(
  `setup openOutsideDoor connectAiApp setNothingLeaves createApiKey makeAddonKey startPasskey addPasskey startPasskeyLogin passkeyLogin
   backupNow restoreBackup showRecoveryCode saveAwayBackup copyAwayNow bringBackCopy startPractice endPractice
   saveDataExport exportDataNow makeOpenCopy connectRelay changeRelay saveAiReach saveSlackChat saveOtherEngine speakToText
   saveOwnApp removeOwnApp startOwnAccount ownAccountProgress disconnectOwnAccount
   startOwnLogin finishOwnLogin updates lookForUpdate downloadUpdate setAutoUpdate updateLater
   startUpdateFile addUpdatePart installUpdate setOpenAtLogin setStayAwake`.split(/\s+/),
);

/** Handles POST /api/<operation>. */
export async function handleApi(
  ctx: Ctx,
  req: IncomingMessage,
  res: ServerResponse,
  name: string,
  body: Buffer,
  options: AppOptions,
  from: CameBy = { door: 'here', address: '' },
): Promise<void> {
  const { door } = from;
  const outside = door !== 'here';
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new HttpError(405, 'Use POST');
  }
  checkBrowserSafety(req, outside);
  if (req.headers['x-sam-here'] === '1') options.night?.someoneWorks();
  if (outside && ONLY_HERE.has(name)) {
    throw new HttpError(403, 'For safety, that only works at SAM’s own computer.');
  }
  const args = body.length === 0 ? {} : parseJsonObject(body);
  const registry = options.registry ?? builtInActions();
  const home = options.practiceOf ?? ctx;

  // Signing in and first-time setup are the only calls without a session.
  if (name === 'setup') {
    const owner = createFirstOwner(home, {
      email: str(args, 'email'),
      name: str(args, 'name'),
      password: str(args, 'password'),
    });
    // A new business starts with the strict switch on; the owner can turn it off.
    setNothingLeaves(home, owner, true);
    const s = login(home, owner.email, str(args, 'password'));
    res.setHeader('Set-Cookie', sessionCookie(s.token, 14 * 86_400));
    sendJson(res, 200, { user: s.user });
    return;
  }
  if (name === 'needsSetup') {
    // Opened from the disk image, or by macOS from a hidden folder: said before anything else.
    const place = outside ? undefined : await options.updates?.place();
    sendJson(res, 200, {
      needsSetup: listUsersCount(home) === 0,
      ...(place === 'image' || place === 'moved' ? { place } : {}),
    });
    return;
  }
  if (name === 'login') {
    let s: Session;
    try {
      const code = optStr(args, 'code');
      s =
        door === 'here'
          ? login(home, str(args, 'email'), str(args, 'password'), code)
          : loginFromOutside(
              home,
              { door, address: from.address, browser: req.headers['user-agent'] ?? '' },
              {
                email: str(args, 'email'),
                password: str(args, 'password'),
                ...(code === undefined ? {} : { code }),
              },
            );
    } catch (error) {
      // Right password, two-step sign-in on: the screen asks for the code next.
      if (!isSamError(error, 'UNAUTHORIZED') || error.details?.needsCode !== true) throw error;
      sendJson(res, 200, { needsCode: true });
      return;
    }
    res.setHeader('Set-Cookie', sessionCookie(s.token, 14 * 86_400, outside));
    sendJson(res, 200, {
      user: s.user,
      operations: operationsFor(s.user),
      twoStepSetupNeeded: twoStepSetupNeeded(home, s.user),
    });
    return;
  }
  const origin = `http${outside ? 's' : ''}://${req.headers.host ?? ''}`;
  if (name === 'startPasskeyLogin') {
    sendJson(res, 200, startPasskeyLogin(home));
    return;
  }
  if (name === 'passkeyLogin') {
    const s = passkeyLogin(home, args as never, origin);
    res.setHeader('Set-Cookie', sessionCookie(s.token, 14 * 86_400));
    sendJson(res, 200, { user: s.user });
    return;
  }
  if (name === 'ownLoginWays') {
    sendJson(res, 200, outside ? [] : ownLoginWays(home));
    return;
  }
  if (name === 'startOwnLogin') {
    sendJson(res, 200, startOwnLogin(home, args.provider, origin));
    return;
  }
  if (name === 'finishOwnLogin') {
    const s = finishOwnLogin(home, str(args, 'ticket'), optStr(args, 'code'));
    if (s !== null && 'token' in s) {
      res.setHeader('Set-Cookie', sessionCookie(s.token, 14 * 86_400));
    }
    sendJson(res, 200, {
      state: s === null ? 'waiting' : 'token' in s ? 'in' : 'code',
    });
    return;
  }
  const token = cookieToken(req, outside ? OUTSIDE_COOKIE : COOKIE);
  if (name === 'logout') {
    if (token !== undefined) logout(home, token);
    res.setHeader('Set-Cookie', sessionCookie('', 0, outside));
    sendJson(res, 200, { ok: true });
    return;
  }

  const user = authenticateAt(home, token, door);
  const op = allowedOperation(ctx, user, name, options);
  const acting: Ctx = { ...ctx, actor: actorFor(user) };
  if (req.headers.accept === 'application/x-ndjson' && op.reads === true) {
    const closed = new AbortController();
    res.once('close', () => {
      closed.abort();
    });
    await sendInPieces(res, async (progress) =>
      runFor(acting, user, name, op, args, registry, (c, a) =>
        op.run(c, a, {
          user,
          options,
          registry,
          origin,
          whole: acting,
          progress,
          signal: closed.signal,
        }),
      ),
    );
    return;
  }
  const result = await performOperation(ctx, user, name, args, options, { origin });
  if (result instanceof Download) {
    sendRaw(
      res,
      200,
      {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': attachmentHeader(result.name),
        'Content-Length': result.bytes.length,
      },
      result.bytes,
    );
    return;
  }
  sendJson(res, 200, {
    result:
      name === 'me'
        ? {
            user,
            zone: zoneOf(ctx, user.id),
            operations: operationsFor(user).filter(
              (op) =>
                (options.practiceOf === undefined || !NOT_IN_PRACTICE.has(op)) &&
                !(outside && ONLY_HERE.has(op)),
            ),
            twoStepSetupNeeded: twoStepSetupNeeded(home, user),
          }
        : (result ?? null),
  });
}

/** Content-Disposition for a download: always saved, never shown; any name made safe. */
export function attachmentHeader(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function listUsersCount(ctx: Ctx): number {
  return (ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

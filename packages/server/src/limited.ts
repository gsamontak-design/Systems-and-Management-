import {
  assertMayTouch,
  assertSameChange,
  doing,
  can,
  getPendingChange,
  isLimited,
  isSamError,
  keepHiddenLinks,
  NOT_FOR_LIMITED,
  onlySeen,
  SamError,
  asSeenBy,
  seenBy,
  seesPart,
  type ActionRegistry,
  type Ctx,
  type User,
} from '@sam/core';
import { Download, type Args, type Operation } from './opkit.js';

/**
 * Runs an operation for someone who sees only part of the records or fields. Reading happens
 * on a connection where the rest does not exist (core/team/access.ts). Changes happen on the
 * ordinary one, so only the operations below are open: each names the records it touches, and
 * those are checked first. Anything not listed (whole lists, imports, merges, templates) is
 * refused, a new operation included.
 */
const CHANGES = new Set(
  `createContact updateContact archiveContact createCompany updateCompany archiveCompany
   createDeal updateDeal moveDeal archiveDeal addDealContact setDealContactRole removeDealContact
   createTask updateTask setTaskDone deleteTask addNote updateNote deleteNote logActivity
   createTicket updateTicket replyToTicket ticketFromTemplate addTicketStep setTicketStepDone
   removeTicketStep saveTicketFields linkTicketAsset setCallerQuestion sendCallerCode
   askCallerQuestion answerCallerCheck readTicketMood dismissTicketHint createFieldJob
   fieldJobFromBooking updateFieldJob setVisitOrder planVisitOrder addJobPhoto finishFieldJob
   reopenFieldJob setJobLines invoiceFromJob useChecklist tickCheck onMyWay textQuote textInvoice
   setTaskDates createProject updateProject createAsset updateAsset
   attachFile deleteFile sharePortalFile savePlanStep deletePlanStep tickPlanStep setPlanSharing
   createPlanLink stopPlanLink addContactEmail setMainEmail setMarketingEmail labelContactEmail
   removeContactEmail saveContactTopics subscribe unsubscribe
   sendEmail sendText createQuote updateQuote sendQuote createInvoice updateInvoice
   issueInvoice sendInvoice sendPaymentReminder recordPayment
   replyToChat markChatRead setChatStatus ticketFromChat sendChatFile sendAiSuggestion
   dismissAiSuggestion markAiAnswer takeOverChat giveChatToAi markTextAnswer takeOverText giveTextToAi book cancelBooking rescheduleBooking
   repeatBooking cancelBookingAndLater blockTime unblockTime
   logTime updateTimeEntry deleteTimeEntry setAsideAction saveSimpleView
   applyChanges decideChange
   linkContacts unlinkContacts setPlace lookUpCompany takeCompanyFacts watchCompany
   startCall hangUp leaveVoicemail saveCallResult saveCallChoice markCalledBack skipOnCallList saveMyPhone
   addCallNote updateCallNote deleteCallNote readCallNote deleteCallSound
   listenToFile stopListening deleteFileListen
   replyToMail replyToText replyToSocial setAdConsent recordAge removeAgeCheck adjustPoints spendPoints
   addMailNote setMailOwner setMailStatus markMail ticketFromMail
   changePassword startTwoStep confirmTwoStep turnOffTwoStep seenNotifications setAway
   punch askClockChange askShiftChange
   setWorkWeek addDayOff removeDayOff setPhoto
   setTimeZone setLanguage saveSignature startPasskey addPasskey removePasskey connectAiApp
   stopAiConnection createWrittenContract updateWrittenContract deleteWrittenContract
   startReachPhone confirmReachPhone startReachSlack removeReachPerson
   sendToSign cancelSignature
   makeAddonKey stopAddonKey
   startPhonePairing cutOffPhone endOutsideSession answerOutsideAi cutOffOutsideAi`.split(/\s+/),
);

const UPDATES: Record<string, string> = {
  updateContact: 'contacts',
  updateCompany: 'companies',
  updateDeal: 'deals',
  updateTask: 'tasks',
  updateTicket: 'tickets',
  updateProject: 'projects',
  updateNote: 'notes',
  updateCallNote: 'call_notes',
  updateAsset: 'assets',
  updateQuote: 'quotes',
  updateInvoice: 'invoices',
  updateTimeEntry: 'time_entries',
  updateFieldJob: 'field_jobs',
  updateWrittenContract: 'written_contracts',
};

/** Where a new record goes, and which field says whose it is; without one it's the maker's. */
const NEW: Record<string, [part: string, owner: 'ownerId' | 'assignee']> = {
  createContact: ['contact', 'ownerId'],
  createCompany: ['company', 'ownerId'],
  createDeal: ['deal', 'ownerId'],
  createTask: ['task', 'ownerId'],
  createProject: ['project', 'ownerId'],
  createTicket: ['ticket', 'assignee'],
  ticketFromTemplate: ['ticket', 'assignee'],
  ticketFromChat: ['ticket', 'assignee'],
  ticketFromMail: ['ticket', 'assignee'],
};

function withOwner(name: string, args: Args, user: User): Args {
  const [part, owner] = NEW[name] ?? [];
  if (part === undefined || owner === undefined) return args;
  const given = (args[part] ?? {}) as Args;
  if (typeof given !== 'object' || Array.isArray(given)) return args;
  if (given[owner] !== undefined && given[owner] !== null) return args;
  return { ...args, [part]: { ...given, [owner]: owner === 'ownerId' ? user.id : user.name } };
}

/** What an operation does with hidden fields. */
const about = (name: string) => ({
  creating: /^(create|ticketFrom)/.test(name),
  deal: /deal/i.test(name),
  note: /note/i.test(name),
});

/** What reaches customers. SAM's own Staff role sends as it always has. */
export const SENDS = new Set(
  `sendEmail sendText sendCampaign sendAgain sendTestEmail sendQuote sendInvoice
   tellPayChange tellContractPause askForCard retryCardCharge sendPayRequest
   sendPaymentReminder sendStatement sendSurvey sendOwnSurvey sendPortalLink sharePortalFile setPlanSharing
   createPlanLink sendToSign replyToTicket replyToChat replyToMail replyToText replyToSocial letSamPost startTextCampaign
   sendChatFile sendAiSuggestion sendFirstMessage
   startCall leaveVoicemail onMyWay textQuote textInvoice
   solveLinkedTickets updateMajorProblem sendCallerCode inviteGuests enroll enrollList
   runWorkflow decideHeldEntry decideAssistantAsk`.split(/\s+/),
);

/** Whether someone's role lets them do this. */
export const roleAllows = (user: User, name: string, op: Operation): boolean =>
  can(user, op.permission) && (user.roleId === user.role || !SENDS.has(name) || can(user, 'send'));

/** The operations the screens offer someone: what their role allows and their limits leave. */
export const mayUse = (user: User, name: string, op: Operation): boolean =>
  roleAllows(user, name, op) &&
  (!isLimited(user) || op.reads === true || CHANGES.has(name)) &&
  !(user.hiddenFields.includes('notes') && about(name).note);

/** Where the AI itself chooses which records it reads. */
const ASKS_AI = new Set(['ask', 'askForReport']);

/** Takes out, or puts back, everything at once: sealed clients would go with it. */
const ALL_DATA = new Set(
  `backupNow restoreBackup showRecoveryCode saveAwayBackup copyAwayNow bringBackCopy startPractice
   saveDataExport exportDataNow mergeMany exportAiReceipts makeOpenCopy shareHandover`.split(/\s+/),
);

export async function runFor(
  ctx: Ctx,
  user: User,
  name: string,
  op: Operation,
  args: Args,
  registry: ActionRegistry,
  work: (ctx: Ctx, args: Args) => unknown,
): Promise<unknown> {
  // So a receipt of the AI says what it was for, and for whom.
  const run = (c: Ctx, a: Args) => doing(name, user.name, () => work(c, a));
  if (op.reads === true) {
    return seenBy(ctx, ASKS_AI.has(name) ? asSeenBy(ctx, user, 'ai') : user, (c) => run(c, args));
  }
  if (!seesPart(user)) return run(ctx, args);
  if (isLimited(user) ? !CHANGES.has(name) : ALL_DATA.has(name)) {
    throw new SamError('FORBIDDEN', NOT_FOR_LIMITED);
  }
  const allowed = await seenBy(ctx, user, (c) => {
    if (name === 'applyChanges') {
      for (const change of Array.isArray(args.changes) ? (args.changes as Args[]) : []) {
        assertSameChange(ctx, c, registry, user, { tool: String(change.tool), args: change.args });
      }
    } else if (name === 'decideChange' && args.approve === true) {
      // Only changes asked for in their own name are there to find.
      assertSameChange(ctx, c, registry, user, getPendingChange(c, String(args.id)));
    } else {
      const checked = withOwner(name, assertMayTouch(ctx, c, user, args, about(name)), user);
      const table = UPDATES[name];
      if (table === undefined || typeof checked.patch !== 'object') return checked;
      const patch = keepHiddenLinks(ctx, c, table, String(args.id), (checked.patch ?? {}) as Args);
      return { ...checked, patch };
    }
    return assertMayTouch(ctx, c, user, args, about(name));
  });
  let result: unknown;
  try {
    result = await run(ctx, allowed);
  } catch (error) {
    // "There is already one like this" may name a record that is hidden from them.
    if (isSamError(error) && error.details?.existingId !== undefined) {
      throw new SamError(error.code, error.message);
    }
    throw error;
  }
  // A file can't be looked through for what is hidden, so it is not handed over.
  if (result instanceof Download) throw new SamError('FORBIDDEN', NOT_FOR_LIMITED);
  // Through JSON first: what is checked is exactly what is sent.
  const plain: unknown = result === undefined ? null : JSON.parse(JSON.stringify(result));
  return seenBy(ctx, user, (c) => onlySeen(ctx, c, user, plain));
}

import { z } from 'zod';
import {
  activitySchemas,
  assetSchemas,
  companySchemas,
  contactSchemas,
  dealSchemas,
  expenseSchemas,
  invoiceSchemas,
  noteSchemas,
  productSchemas,
  projectSchemas,
  quoteSchemas,
  recordSchemas,
  taskSchemas,
  ticketSchemas,
  timeSchemas,
  type ApiPart,
} from '@sam/core';
import { NOT_IN_PRACTICE } from '../practice.js';
import type { Args, Operation } from '../opkit.js';

/**
 * The addresses of SAM's public API. Each one is a stable name for an operation the screens
 * already use, so there is one set of rules: roles, limits, checks and the activity log are
 * the operation's own. Once here, an address and its fields keep their meaning.
 */
export interface Route {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Under /v1, with {id}-like places. */
  path: string;
  /** The operation it runs. */
  op: string;
  part: ApiPart;
  /** What it does, in a few words. */
  summary: string;
  /** Filters in the address (lists), checked by the operation itself. */
  query?: z.ZodType;
  body?: z.ZodType;
  /** Shapes the places, filters and body into what the operation takes. */
  args: (places: Record<string, string>, given: Args) => Args;
  /** Takes the record out of an answer made for a screen. */
  pick?: (result: never) => unknown;
  /** Never reaches a customer, although the operation can. */
  quiet?: true;
}

const none = z.object({}).strict();
const id = (p: Record<string, string>) => ({ id: p.id ?? '' });
const filters = (_p: Record<string, string>, q: Args) => q;

interface Kind {
  /** "contacts": the address. */
  path: string;
  /** "contact": what one is called, in words and as the operation's argument. */
  one: string;
  arg?: string;
  part: ApiPart;
  schemas: { create: z.ZodType; update?: z.ZodType; list?: z.ZodType };
  ops: { list?: string; get?: string; create?: string; update?: string; remove?: string };
  /** Where the record sits in the answer the screen gets. */
  pick?: (result: never) => unknown;
  pickList?: (result: never) => unknown;
}

function crud(k: Kind): Route[] {
  const { path, one, part, ops, schemas } = k;
  const an = /^[aeio]/.test(one) ? 'an' : 'a';
  const arg = k.arg ?? one;
  const out: Route[] = [];
  if (ops.list !== undefined) {
    out.push({
      ...{ method: 'GET', path: `/${path}`, op: ops.list, part, summary: `List ${path}` },
      query: schemas.list ?? none,
      args: filters,
      ...(k.pickList === undefined ? {} : { pick: k.pickList }),
    });
  }
  if (ops.get !== undefined) {
    out.push({
      ...{ method: 'GET', path: `/${path}/{id}`, op: ops.get, part, summary: `Get ${an} ${one}` },
      args: id,
      ...(k.pick === undefined ? {} : { pick: k.pick }),
    });
  }
  if (ops.create !== undefined) {
    out.push({
      ...{ method: 'POST', path: `/${path}`, op: ops.create, part, summary: `Add ${an} ${one}` },
      body: schemas.create,
      args: (_p, b) => ({ [arg]: b }),
    });
  }
  if (ops.update !== undefined && schemas.update !== undefined) {
    out.push({
      method: 'PATCH',
      path: `/${path}/{id}`,
      op: ops.update,
      part,
      summary: `Change ${an} ${one} (only the fields you send)`,
      body: schemas.update,
      args: (p, b) => ({ ...id(p), patch: b }),
    });
  }
  if (ops.remove !== undefined) {
    out.push({
      method: 'DELETE',
      path: `/${path}/{id}`,
      op: ops.remove,
      part,
      summary: `Delete ${an} ${one}`,
      args: id,
    });
  }
  return out;
}

/** One more thing to do with a record: POST /deals/{id}/move. */
function step(
  path: string,
  op: string,
  part: ApiPart,
  summary: string,
  body: z.ZodType = none,
  args: Route['args'] = (p, b) => ({ ...id(p), ...b }),
): Route {
  return { method: 'POST', path, op, part, summary, body, args };
}

const archived = z.object({ archived: z.boolean() }).strict();
const text = z.string().min(1);
const of =
  <K extends string>(key: K) =>
  (r: Record<K, unknown>) =>
    r[key];

export const ROUTES: Route[] = [
  // ---- People ----
  ...crud({
    ...{ path: 'contacts', one: 'contact', part: 'people', schemas: contactSchemas },
    ops: { list: 'contacts', get: 'contact', create: 'createContact', update: 'updateContact' },
    pick: of('contact'),
  }),
  step(
    '/contacts/{id}/archive',
    'archiveContact',
    'people',
    'Archive a contact or bring it back',
    archived,
  ),
  {
    ...{ method: 'GET', path: '/contacts/{id}/notes', op: 'contact', part: 'people' },
    summary: 'List the notes on a contact',
    args: id,
    pick: of('notes'),
  },
  ...crud({
    ...{ path: 'companies', one: 'company', part: 'people', schemas: companySchemas },
    ops: { list: 'companies', get: 'company', create: 'createCompany', update: 'updateCompany' },
    pick: of('company'),
  }),
  step(
    '/companies/{id}/archive',
    'archiveCompany',
    'people',
    'Archive a company or bring it back',
    archived,
  ),
  ...crud({
    ...{ path: 'notes', one: 'note', part: 'people', schemas: noteSchemas },
    ops: { create: 'addNote', update: 'updateNote', remove: 'deleteNote' },
  }),
  ...crud({
    ...{
      path: 'activities',
      one: 'activity',
      arg: 'log',
      part: 'people',
      schemas: activitySchemas,
    },
    ops: { create: 'logActivity' },
  }),
  // ---- Sales ----
  ...crud({
    ...{ path: 'pipelines', one: 'pipeline', part: 'sales', schemas: { create: none } },
    ops: { list: 'pipelines' },
  }),
  ...crud({
    ...{ path: 'deals', one: 'deal', part: 'sales', schemas: dealSchemas },
    ops: { list: 'deals', get: 'deal', create: 'createDeal', update: 'updateDeal' },
  }),
  step(
    '/deals/{id}/move',
    'moveDeal',
    'sales',
    'Move a deal to another stage (a lost deal needs a reason)',
    z.object({ stageId: text, reason: text.optional(), competitor: text.optional() }).strict(),
  ),
  step('/deals/{id}/archive', 'archiveDeal', 'sales', 'Archive a deal or bring it back', archived),
  // ---- Work ----
  ...crud({
    ...{ path: 'tasks', one: 'task', part: 'work', schemas: taskSchemas },
    ops: { list: 'tasks', create: 'createTask', update: 'updateTask', remove: 'deleteTask' },
  }),
  step(
    '/tasks/{id}/done',
    'setTaskDone',
    'work',
    'Tick a task off or open it again',
    z.object({ done: z.boolean() }).strict(),
  ),
  ...crud({
    ...{ path: 'projects', one: 'project', part: 'work', schemas: projectSchemas },
    ops: {
      ...{ list: 'projects', get: 'project', create: 'createProject', update: 'updateProject' },
      remove: 'deleteProject',
    },
    pick: of('project'),
  }),
  ...crud({
    ...{
      path: 'time-entries',
      one: 'time entry',
      arg: 'entry',
      part: 'work',
      schemas: timeSchemas,
    },
    ops: {
      ...{ list: 'timeEntries', create: 'logTime', update: 'updateTimeEntry' },
      remove: 'deleteTimeEntry',
    },
  }),
  // ---- Support ----
  ...crud({
    ...{ path: 'tickets', one: 'ticket', part: 'support', schemas: ticketSchemas },
    ops: { list: 'tickets', get: 'ticket', create: 'createTicket', update: 'updateTicket' },
    pick: of('ticket'),
  }),
  {
    ...{ method: 'GET', path: '/tickets/{id}/messages', op: 'ticket', part: 'support' },
    summary: 'List the messages on a ticket',
    args: id,
    pick: of('messages'),
  },
  step(
    '/tickets/{id}/replies',
    'replyToTicket',
    'support',
    'Answer the customer',
    z.object({ body: text }).strict(),
    (p, b) => ({ ...id(p), reply: b }),
  ),
  {
    ...step(
      '/tickets/{id}/notes',
      'replyToTicket',
      'support',
      'Add a note only the team sees',
      z.object({ body: text }).strict(),
      (p, b) => ({ ...id(p), reply: { ...b, internal: true } }),
    ),
    quiet: true,
  },
  ...crud({
    ...{ path: 'equipment', one: 'asset', part: 'support', schemas: assetSchemas },
    ops: { list: 'assets', get: 'asset', create: 'createAsset', update: 'updateAsset' },
    pick: of('asset'),
  }),
  // ---- Money ----
  ...crud({
    ...{ path: 'products', one: 'product', part: 'money' },
    schemas: {
      ...productSchemas,
      list: z.object({ search: text.optional(), includeInactive: z.boolean().optional() }).strict(),
    },
    ops: { list: 'products', create: 'createProduct', update: 'updateProduct' },
  }),
  ...crud({
    ...{ path: 'quotes', one: 'quote', part: 'money' },
    schemas: {
      ...quoteSchemas,
      list: z
        .object({
          status: z.enum(['draft', 'sent', 'accepted', 'declined', 'expired']).optional(),
          contactId: text.optional(),
          dealId: text.optional(),
        })
        .strict(),
    },
    ops: {
      ...{ list: 'quotes', get: 'quote', create: 'createQuote', update: 'updateQuote' },
      remove: 'deleteQuote',
    },
    pick: of('quote'),
  }),
  step('/quotes/{id}/send', 'sendQuote', 'money', 'Email a quote to the customer'),
  ...crud({
    ...{ path: 'invoices', one: 'invoice', part: 'money' },
    schemas: {
      ...invoiceSchemas,
      list: z
        .object({
          status: z.enum(['draft', 'open', 'paid', 'void']).optional(),
          contactId: text.optional(),
          overdue: z.boolean().optional(),
        })
        .strict(),
    },
    ops: {
      ...{ list: 'invoices', get: 'invoice', create: 'createInvoice', update: 'updateInvoice' },
      remove: 'deleteInvoice',
    },
    pick: of('invoice'),
  }),
  step(
    '/invoices/{id}/issue',
    'issueInvoice',
    'money',
    'Issue an invoice (it can’t be changed after)',
  ),
  step('/invoices/{id}/send', 'sendInvoice', 'money', 'Email an invoice to the customer'),
  step('/invoices/{id}/void', 'voidInvoice', 'money', 'Cancel an issued invoice'),
  {
    ...{ method: 'GET', path: '/invoices/{id}/payments', op: 'invoice', part: 'money' },
    summary: 'List the payments on an invoice',
    args: id,
    pick: of('payments'),
  },
  step(
    '/invoices/{id}/payments',
    'recordPayment',
    'money',
    'Write down a payment you received',
    invoiceSchemas.payment,
    (p, b) => ({ ...id(p), payment: b }),
  ),
  ...crud({
    ...{ path: 'expenses', one: 'expense', part: 'money', schemas: expenseSchemas },
    ops: {
      ...{ list: 'expenses', create: 'createExpense', update: 'updateExpense' },
      remove: 'deleteExpense',
    },
    pickList: of('expenses'),
  }),
  ...crud({
    ...{ path: 'orders', one: 'order', part: 'money', schemas: { create: none } },
    ops: { list: 'salesOrders', get: 'salesOrder' },
  }),
  // ---- The business's own kinds of records ----
  ...crud({
    ...{ path: 'objects', one: 'object', part: 'records', schemas: { create: none } },
    ops: { list: 'objects' },
  }),
  {
    ...{ method: 'GET', path: '/objects/{object}/records', op: 'records', part: 'records' },
    summary: 'List records of one kind',
    query: z
      .object({
        ...{ search: text.optional(), contactId: text.optional(), companyId: text.optional() },
        ...{ dealId: text.optional(), includeArchived: z.boolean().optional() },
        ...{ limit: z.number().int().min(1).max(500).optional(), after: text.optional() },
      })
      .strict(),
    args: (p, q) => ({ object: p.object ?? '', filter: q }),
  },
  {
    ...{ method: 'POST', path: '/objects/{object}/records', op: 'createRecord', part: 'records' },
    summary: 'Add a record of one kind',
    body: recordSchemas.create,
    args: (p, b) => ({ object: p.object ?? '', record: b }),
  },
  {
    ...{ method: 'PATCH', path: '/records/{id}', op: 'updateRecord', part: 'records' },
    summary: 'Change a record (only the fields you send)',
    body: recordSchemas.update,
    args: (p, b) => ({ ...id(p), patch: b }),
  },
];

/**
 * Never through a key, because a person must do it: what an approval is for, what shows a
 * stored password or secret address, and everything in NOT_IN_PRACTICE (connections, keys,
 * copies of the data and people's sign-ins) or that only the owner may do.
 */
export const ONLY_A_PERSON = new Set(
  `applyChanges decideChange decideApproval decideWorkflowCheck decideQuoteApproval
   decideContentApproval decideChangeRequest decideHeldEntry saveApprovalRule setMarketingApproval
   saveChatQuestions saveTextAnswers
   setAutomationChecks setAiToolRule setAiStopped setAiLogDays setAiPrivateFields
   savePayDetails tellPayChange setDocumentPages saveWithdrawSettings
   refundPayment finishRefund revokeApiKey apiKeys
   connections apps appAccounts inboundWebhooks setInboundWebhookDisabled outgoingWebhooks
   setOutgoingWebhookDisabled deleteOutgoingWebhook webhookDeliveries liveLinks discordInbox
   relay calendarFeeds aiConnections passkeys startPasskeyLogin moveToReal
   addonKeys setBasketEmail aiReach confirmReachPhone removeReachPerson speakToText webLookups
   me twoStepStatus seenNotifications setAway setTimeZone saveSignature setLanguage
   decideAssistantAsk assistantAsks aiDoor closeAiDoor phonePairing outsideMine outsideAiRequest
   phone savePhone saveMyPhone callInfo phoneMenu savePhoneMenu saveMissedSender removeMissedSender
   voiceMessages saveCallChoice
   removeOtherEngine removeSlackChat awayBackup connectables shops ownApps
   socialAccounts letSamPost leadForms updateLeadForm removeLeadForm approveReviewAnswer
   setKeepReviewEmails setConsentCoversAds exportAdList exportAdCustomers
   dataExport saveDataExport exportDataNow savePortalAbout clientLetterPdf
   calendarConnection decideCalendarAsk cloudDrives cloudFilesForTeam
   logTargets saveLogTarget deleteLogTarget testLogTarget restartLogTarget sendFirstMessage`.split(
    /\s+/,
  ),
);

export const byKey = (name: string, op: Operation): boolean =>
  op.permission !== 'manage_team' && !NOT_IN_PRACTICE.has(name) && !ONLY_A_PERSON.has(name);

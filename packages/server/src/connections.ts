import { z } from 'zod';
import { createPhoneWork } from './phoneWork.js';
import {
  checkMailbox as realCheckMailbox,
  createSmtpTransport,
  createTwilioTransport,
  IMAP_PRESETS,
  SMTP_PRESETS,
  type ImapConfig,
  type SmtpConfig,
  type SmtpPreset,
  type SmtpTransport,
} from '@sam/channels';
import {
  doing,
  findPromises,
  nightSettings,
  nightStep,
  rehearseNext,
  retestRehearsal,
  signReceipts,
  ratesAutoUpdate,
  refreshRatesIfDue,
  autoBackup,
  lockBackups,
  billRecurringInvoices,
  openRecurringTickets,
  builtInActions,
  checkDiscord,
  checkFeeds,
  hasShops,
  sendBasketEmails,
  syncShops,
  checkMetaLeads,
  checkSocialInbox,
  countPosts,
  hasPostsToCount,
  hasPostsToSend,
  publishDuePosts,
  readsMetaLeads,
  readsSocialInbox,
  createLiveLinks,
  listLiveLinks,
  type openLiveSocket,
  readsDiscord,
  hasFeeds,
  checkOverdueInvoices,
  remindClockOut,
  warnWhoWaits,
  checkServiceTargets,
  expireQuotes,
  chargeLateFees,
  keepDetailsCurrent,
  progressFromEmails,
  makeRenewalDeals,
  publishDocumentPages,
  publishWithdrawPage,
  publishQuotePages,
  publishSignatures,
  getCalendarFeeds,
  publishBookingPages,
  publishHelpCentre,
  publishLandingPages,
  publishPopups,
  publishReviews,
  publishHelperJobs,
  collectHelperPhotos,
  bulkMailbox,
  setBulkMailbox,
  postmarkStream,
  takePostmarkRefusals,
  remindGuests,
  publishStatusPage,
  publishFileLinks,
  sendBookingEmails,
  sendWithdrawalReceipts,
  sendBookingReminders,
  tellAboutVisits,
  sendReviewRequests,
  publishFormStates,
  sendOptInEmails,
  sendSignatureMail,
  syncBusyTimes,
  syncOutside,
  getRelayConnection,
  getSmsAccount,
  forgetMailbox,
  getOwnAccount,
  hasOutsidePlace,
  getSettings,
  ownAccessToken,
  listMailboxes,
  morningCheck,
  noteAwake,
  logAddress,
  MAIN_MAILBOX,
  mailboxKey,
  normalizeEmail,
  updateMailbox,
  type MailboxAbout,
  type MailboxInfo,
  type OutgoingEmail,
  ollamaStatus,
  parseInput,
  pullModel,
  pullRelay,
  runPartners,
  takeTextsIn,
  sendDueTexts,
  phoneSettings,
  campaignTemplates,
  checkTextDeliveries,
  collectTextFiles,
  expirePoints,
  pushChatReplies,
  aiStopped,
  answerReach,
  createSlackChat,
  otherEngineStatus,
  reachSettings,
  reachWaiting,
  answerAiVisitors,
  answerChats,
  answerTexts,
  publishAiDoor,
  tidyAiVisitors,
  collectChatFiles,
  collectFormFiles,
  collectPortalUploads,
  latestPortalNews,
  offerOpenCopy,
  registerReadDocument,
  type Listener,
  type BarcodeReader,
  type Readers,
  getAiAnswers,
  publishChatAi,
  translateChats,
  readSecret,
  recomputeScores,
  hasLogTargets,
  runOutgoingWebhooks,
  sendLogs,
  checkAssetRenewals,
  clearOldAiQuestions,
  checkContracts,
  awayBackupStatus,
  dataExportDue,
  dataExportStatus,
  exportDataNow,
  copyAwayIfDue,
  retentionIfDue,
  checkNumbers,
  checkStuckDeals,
  sendDigest,
  sendDueReports,
  takeDueReminders,
  readNextTicketMood,
  ticketMoodOn,
  registerEmailActions,
  registerAiActions,
  registerAgentAction,
  closeBrokenRuns,
  hasScheduledAgents,
  runDueAgents,
  registerAppActions,
  createOllamaModel,
  addressLookupOn,
  LOOKUP_EVERY_MS,
  lookUpNextPlace,
  checkWatchedCompanies,
  hasWatchDue,
  type ChatModel,
  type Dns,
  registerMakePdf,
  registerSmsActions,
  registerWebRequestAction,
  saveSecret,
  saveSmsAccount,
  saveStripeAccount,
  SamError,
  fillWaits,
  remindPacks,
  runBookingCards,
  sendBookingPapers,
  sendGiftCards,
  runCardPayments,
  preparePayLinks,
  publishOwnSurveys,
  syncOnlinePayments,
  stripeStatus,
  syncStripePayments,
  tick,
  type ActionRegistry,
  type Ctx,
  type EmailTransport,
  type OllamaStatus,
  type LocalEngine,
  SAM_AI_NAME,
  type SmsAccount,
  type SmsTransport,
  type StripeAccount,
  type Workspace,
} from '@sam/core';
import { createHookReplies } from './hookReplies.js';
import { pushPortal } from './portalPush.js';
import { readersOf } from './readers.js';
import type { Updates } from './updates.js';
import type { NightWatch } from './nightWatch.js';

/**
 * The business's own accounts (mailbox, Twilio, Stripe), the local AI's setup, and the work
 * SAM does in the background while it is open. Passwords and keys are kept encrypted in the
 * workspace database (see core/src/security/secretBox.ts) and never sent back to the screens.
 */

const PRESETS = Object.keys(SMTP_PRESETS) as [SmtpPreset, ...SmtpPreset[]];

/** What the Settings screen sends: one provider, one address and one app password. */
const mailboxInput = z
  .object({
    preset: z.enum(PRESETS).optional(),
    smtpHost: z.string().trim().min(1).max(253).optional(),
    smtpPort: z.number().int().min(1).max(65_535).optional(),
    imapHost: z.string().trim().min(1).max(253).optional(),
    imapPort: z.number().int().min(1).max(65_535).optional(),
    user: z.string().trim().min(3).max(320),
    password: z.string().min(1).max(1000),
    /** Read the mailbox for replies, unsubscribes and bounces. Default on. */
    readReplies: z.boolean().optional(),
    /** New emails (not replies) become support tickets. */
    newMailTickets: z.boolean().optional(),
  })
  .strict()
  .refine((m) => m.preset !== undefined || m.smtpHost !== undefined, {
    error: 'pick your email provider or enter the outgoing mail server',
    path: ['smtpHost'],
  })
  .refine(
    (m) =>
      m.preset !== undefined ||
      m.readReplies === false ||
      m.imapHost !== undefined ||
      m.newMailTickets === true,
    { error: 'enter the incoming mail server, or turn off reading replies', path: ['imapHost'] },
  );
export type MailboxInput = z.input<typeof mailboxInput>;

/** A mailbox that signs in with Google or Microsoft, through a connected account. */
const accountMailbox = z
  .object({
    accountId: z.string().min(1),
    readReplies: z.boolean().optional(),
    newMailTickets: z.boolean().optional(),
  })
  .strict();

interface StoredMailbox {
  /** The connected account whose key is used, fetched fresh each time (see withKey). */
  ownAccount?: string;
  smtp: SmtpConfig;
  /** A mail service signs in with a user name; this is the address it sends from. */
  from?: string;
  /** The part of Postmark that marketing email goes through. */
  stream?: string;
  imap: ImapConfig | null;
  newMailTickets: boolean;
  /** Whether new people who write become contacts. Not chosen yet: only when tickets are on. */
  newMailContacts?: boolean;
}

export function mailboxFromInput(input: MailboxInput): StoredMailbox {
  const m = parseInput(mailboxInput, input, 'mailbox');
  const auth = { type: 'password' as const, password: m.password };
  const smtp: SmtpConfig = {
    ...(m.preset === undefined ? {} : { preset: m.preset }),
    ...(m.smtpHost === undefined ? {} : { host: m.smtpHost }),
    ...(m.smtpPort === undefined ? {} : { port: m.smtpPort }),
    user: m.user,
    auth,
  };
  const reads = m.readReplies !== false || m.newMailTickets === true;
  const imapHost = m.imapHost ?? (m.preset === undefined ? undefined : IMAP_PRESETS[m.preset].host);
  const imap: ImapConfig | null =
    reads && imapHost !== undefined
      ? {
          host: imapHost,
          ...(m.imapPort === undefined ? {} : { port: m.imapPort }),
          user: m.user,
          auth,
        }
      : null;
  return { smtp, imap, newMailTickets: m.newMailTickets === true };
}

function mailboxFromAccount(ctx: Ctx, input: unknown): StoredMailbox {
  const m = parseInput(accountMailbox, input, 'mailbox');
  const account = getOwnAccount(ctx, m.accountId);
  const preset =
    account.provider === 'google' ? 'gmail' : account.personal ? 'outlook' : 'microsoft365';
  const how = {
    preset,
    user: account.email,
    auth: { type: 'oauth2', accessToken: 'fetched when needed' },
  } as const;
  const reads = m.readReplies !== false || m.newMailTickets === true;
  return {
    ownAccount: account.id,
    smtp: how,
    imap: reads ? how : null,
    newMailTickets: m.newMailTickets === true,
  };
}

/** A mail service for marketing email: Amazon SES or Postmark. */
const serviceInput = z.discriminatedUnion('service', [
  z
    .object({
      service: z.literal('ses'),
      region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/),
      user: z.string().trim().min(10).max(200),
      password: z.string().trim().min(10).max(1000),
      from: z.email().max(320),
    })
    .strict(),
  z
    .object({
      service: z.literal('postmark'),
      password: z.string().trim().min(10).max(1000),
      from: z.email().max(320),
    })
    .strict(),
]);

async function mailServiceFrom(input: unknown, fetchImpl: typeof fetch) {
  const v = parseInput(serviceInput, input, 'mail service');
  const ses = v.service === 'ses';
  const box: StoredMailbox = {
    smtp: {
      host: ses ? `email-smtp.${v.region}.amazonaws.com` : 'smtp-broadcasts.postmarkapp.com',
      port: 587,
      // Postmark takes its token as both.
      user: ses ? v.user : v.password,
      auth: { type: 'password', password: v.password },
    },
    from: v.from,
    ...(ses ? {} : { stream: await postmarkStream(v.password, fetchImpl) }),
    imap: null,
    newMailTickets: false,
  };
  return { box, name: ses ? 'Amazon SES' : 'Postmark' };
}

function readMailbox(ctx: Ctx, id = MAIN_MAILBOX): StoredMailbox | null {
  const saved = readSecret(ctx, mailboxKey(id));
  return saved === null ? null : (JSON.parse(saved) as StoredMailbox);
}

const writeMailbox = (ctx: Ctx, id: string, value: StoredMailbox) => {
  saveSecret(ctx, mailboxKey(id), JSON.stringify(value));
};

/** The mailbox an email leaves from: the one asked for, else the default one. */
function sendingBox(ctx: Ctx, id?: string): { about: MailboxInfo; account: StoredMailbox } | null {
  const boxes = listMailboxes(ctx).filter((m) => m.email !== null);
  const about = boxes.find((m) => m.id === id) ?? boxes.find((m) => m.isDefault) ?? boxes[0];
  const account = about === undefined ? null : readMailbox(ctx, about.id);
  return about === undefined || account === null ? null : { about, account };
}

const serverName = ({ smtp }: StoredMailbox) =>
  smtp.host ?? (smtp.preset === undefined ? '' : SMTP_PRESETS[smtp.preset].label);

export interface JobState {
  name: string;
  label: string;
  /** False while the account it needs is not connected. */
  active: boolean;
  lastRun: string | null;
  lastError: string | null;
}

export interface AiState extends OllamaStatus {
  /** What the person sees the AI called. */
  name: string;
  /** "builtin": SAM's own engine (in SAM.app); "ollama": an Ollama the person installed. */
  engine: 'builtin' | 'ollama';
  /** Size of the one-time download with the built-in engine, else null. */
  downloadBytes: number | null;
  /** Why the built-in AI cannot run on this computer (too little memory), or null. */
  unavailable: string | null;
  /** The model SAM uses, or null when the AI is turned off. */
  model: string | null;
  /** The model is downloaded and Ollama is running. */
  ready: boolean;
  download: { model: string; status: string; percent: number | null; error: string | null } | null;
  ollamaDownloadUrl: string;
  /** The other computer whose AI answers instead of this one's, or null. */
  elsewhere: string | null;
}

export interface MailboxStatus extends MailboxInfo {
  server: string;
  readsReplies: boolean;
  newMailTickets: boolean;
  newMailContacts: boolean;
  /** Where the team sends email to be logged. */
  logAddress: string | null;
  /** Why it could not be read last time, or null. */
  problem: string | null;
}

export interface ConnectionStatus {
  mailbox:
    | { connected: false }
    | {
        connected: true;
        email: string;
        server: string;
        readsReplies: boolean;
        newMailTickets: boolean;
        newMailContacts: boolean;
      };
  /** Every connected mailbox, the first one on top. */
  mailboxes: MailboxStatus[];
  texts: { connected: false } | { connected: true; from: string; whatsapp: boolean };
  stripe: { connected: false } | { connected: true; live: boolean };
  relay: { connected: boolean };
  jobs: JobState[];
}

/** What the app API needs from the running app to set up accounts and the AI. */
export interface Connections {
  status: (ctx: Ctx) => ConnectionStatus;
  /** Saves the first mailbox, or the one with this id. */
  saveMailbox: (ctx: Ctx, input: unknown, id?: string) => Promise<{ email: string }>;
  /** Connects one more. */
  addMailbox: (
    ctx: Ctx,
    input: unknown,
    about: MailboxAbout,
  ) => Promise<{ id: string; email: string }>;
  /** Connects a mail service and sends marketing email through it from now on. */
  addMailService: (c: Ctx, input: unknown) => Promise<void>;
  removeMailbox: (ctx: Ctx, id?: string) => void;
  /** Turns "new people who email us become contacts" on or off. */
  setNewMailContacts: (ctx: Ctx, on: boolean, id?: string) => { on: boolean };
  /** The server email is sent through, or "" without a mailbox. */
  mailServer: (ctx: Ctx) => string;
  saveTexts: (ctx: Ctx, input: unknown) => { from: string };
  saveStripe: (ctx: Ctx, input: unknown) => { live: boolean };
  aiStatus: () => Promise<AiState>;
  aiDownload: () => Promise<AiState>;
}

export interface ConnectionDeps {
  /** For tests: how mail servers and Twilio are reached. */
  makeSmtp?: typeof createSmtpTransport;
  checkMailbox?: typeof realCheckMailbox;
  makeSms?: (account: SmsAccount) => SmsTransport;
  /** Where Ollama listens, and how to reach it (tests). */
  ollama?: { baseUrl?: string; fetch?: typeof fetch };
  /** How Stripe, the relay and web requests are reached (tests). */
  fetch?: typeof fetch;
  /** How live links are opened (tests). */
  openLive?: typeof openLiveSocket;
  /** How domain records are looked up (tests). */
  dns?: Dns;
  /** How PDFs, photos and scans are read (tests). */
  readers?: Readers;
  /** How a barcode in a photo is read (tests). */
  readBarcode?: BarcodeReader;
  listener?: Listener;
}

export interface Background {
  registry: ActionRegistry;
  email: EmailTransport;
  sms: SmsTransport;
  connections: Connections;
  /** Starts the background work; each job first runs after `firstRunMs`. */
  start: (options?: { firstRunMs?: number; everyMs?: Partial<Record<JobName, number>> }) => void;
  /** Runs one job now (used by tests and the "check now" button). */
  runJob: (name: JobName) => Promise<void>;
  stop: () => void;
}

const JOBS = {
  automations: { label: 'Automations', everyMs: 15_000 },
  mailbox: { label: 'Reading your mailbox', everyMs: 120_000 },
  relay: { label: 'Website visits, forms and chat', everyMs: 60_000 },
  stripe: { label: 'Card payments from Stripe', everyMs: 300_000 },
  invoices: { label: 'Repeat invoices, late fees, overdue and expired quotes', everyMs: 3_600_000 },
  bookings: {
    label: 'Booking emails, reminders, review requests and your calendars',
    everyMs: 300_000,
  },
  service: {
    label: 'Ticket response targets, repeating tickets and task reminders',
    everyMs: 300_000,
  },
  publish: { label: 'Pages, help centre and bookings on your website', everyMs: 600_000 },
  scores: {
    label: 'Lead scores, stuck deals, contracts and renewals',
    everyMs: 3_600_000,
  },
  refusals: { label: 'Who the mail service may not email', everyMs: 900_000 },
  digest: { label: 'Weekly summary and scheduled reports', everyMs: 300_000 },
  backup: { label: 'Daily backup', everyMs: 3_600_000 },
  safeCopy: { label: 'Copy to another place', everyMs: 3_600_000 },
  dataFiles: { label: 'Data as files for other programs', everyMs: 300_000 },
  webhooks: { label: 'Outgoing webhooks', everyMs: 15_000 },
  logs: { label: 'Sending logs to your monitoring tool', everyMs: 60_000 },
  rates: { label: 'Exchange rates', everyMs: 600_000 },
  feeds: { label: 'Feeds that start automations', everyMs: 60_000 },
  shops: { label: 'Online shops', everyMs: 600_000 },
  social: { label: 'Social posts, messages and advertisement forms', everyMs: 60_000 },
  discord: { label: 'Discord messages that start automations', everyMs: 60_000 },
  live: { label: 'Live links', everyMs: 5_000 },
  reach: { label: 'Questions from your team by text and in Slack', everyMs: 5_000 },
  details: { label: 'New details and deals from emails', everyMs: 60_000 },
  agents: { label: 'AI agents with a schedule', everyMs: 60_000 },
  places: { label: 'Finding customers’ places from postcodes', everyMs: LOOKUP_EVERY_MS },
  companies: { label: 'News about companies you watch', everyMs: 600_000 },
  answers: { label: 'AI answers, files and translations in website chat', everyMs: 15_000 },
  texts: { label: 'Texts to a list, and pictures people text you', everyMs: 15_000 },
  calls: { label: 'Calls through your Twilio number', everyMs: 2_000 },
  voicemails: { label: 'Writing down calls and voicemails', everyMs: 30_000 },
  moods: { label: 'The AI’s guess at how customers feel in tickets', everyMs: 30_000 },
  updates: { label: 'Looking for a new version of SAM', everyMs: 3_600_000 },
  awake: { label: 'The morning check', everyMs: 60_000 },
  promises: { label: 'Finding promises in emails, texts and chats', everyMs: 60_000 },
  night: { label: 'Night work', everyMs: 5_000 },
  rehearsal: { label: 'Rehearsing AI answers on past questions', everyMs: 5_000 },
  receipts: { label: 'Signing the log of what the AI did', everyMs: 3_600_000 },
} as const;
export type JobName = keyof typeof JOBS;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A mail server only sends from its own address: any mailbox but the first uses that. */
function fromBox(box: MailboxInfo, email: OutgoingEmail): OutgoingEmail {
  if (box.id === MAIN_MAILBOX || box.email === null || email.from.address === box.email) {
    return email;
  }
  const { replyTo: _, ...rest } = email;
  return { ...rest, from: { name: box.fromName ?? email.from.name, address: box.email } };
}

/**
 * Builds everything SAM does beyond answering the screens: the full set of automation
 * steps (with email and texts sent through the business's own accounts, read fresh each
 * time so a new password works at once), and the background jobs.
 */
export function createBackground(
  ctx: Ctx,
  options: {
    model: string | null;
    /** The local AI for AI steps in automations; made from `model` when left out. */
    chatModel?: ChatModel | null;
    /** SAM's own engine, when SAM.app carries one (else Ollama is used). */
    engine?: LocalEngine | null;
    onError?: (job: JobName, error: unknown) => void;
    deps?: ConnectionDeps;
    /** The workspace folder; the daily backup runs only when it is given. */
    workspace?: Workspace;
    /** New versions of SAM. */
    updates?: Updates;
    /** Whether the Mac is free for night work. */
    night?: NightWatch;
  },
): Background {
  const deps = options.deps ?? {};
  const makeSmtp = deps.makeSmtp ?? createSmtpTransport;
  const check = deps.checkMailbox ?? realCheckMailbox;
  const makeSms =
    deps.makeSms ??
    ((account: SmsAccount) =>
      createTwilioTransport({
        account,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      }));
  const fetchImpl = deps.fetch ?? fetch;

  /** The mailbox with a key that works now; one with a password stays as it is. */
  const withKey = async (c: Ctx, box: StoredMailbox): Promise<StoredMailbox> => {
    if (box.ownAccount === undefined) return box;
    const accessToken = await ownAccessToken(c, box.ownAccount, 'mail', { fetch: fetchImpl });
    const auth = { type: 'oauth2' as const, accessToken };
    return {
      ...box,
      smtp: { ...box.smtp, auth },
      imap: box.imap === null ? null : { ...box.imap, auth },
    };
  };

  const smtp = new Map<string, { key: string; transport: SmtpTransport }>();
  const hangUp = (id: string) => {
    smtp.get(id)?.transport.close();
    smtp.delete(id);
  };
  const email: EmailTransport = {
    send: async (outgoing) => {
      const box = sendingBox(ctx, outgoing.mailbox);
      if (box === null) {
        throw new Error('Connect your mailbox in Settings > Connections to send email.');
      }
      const { id } = box.about;
      const account = await withKey(ctx, box.account);
      const key = JSON.stringify(account.smtp);
      let open = smtp.get(id);
      if (open?.key !== key) {
        hangUp(id);
        open = { key, transport: makeSmtp(account.smtp) };
        smtp.set(id, open);
      }
      return open.transport.send(
        fromBox(
          box.about,
          account.stream === undefined
            ? outgoing
            : {
                ...outgoing,
                headers: { ...outgoing.headers, 'X-PM-Message-Stream': account.stream },
              },
        ),
      );
    },
  };
  const connectedSms = () => {
    const account = getSmsAccount(ctx);
    return account === null ? null : makeSms(account);
  };
  const sms: SmsTransport = {
    send: async (outgoing) => {
      const account = getSmsAccount(ctx);
      if (account === null) {
        throw new Error('Connect your Twilio account in Settings > Connections to send texts.');
      }
      return makeSms(account).send(outgoing);
    },
    delivery: (id) => connectedSms()?.delivery?.(id) ?? Promise.resolve(null),
    templates: () => {
      const account = connectedSms();
      if (account === null) {
        throw new SamError('CONFLICT', 'Connect Twilio in Settings > Connections first');
      }
      return campaignTemplates(account);
    },
    media: (url) => connectedSms()?.media?.(url) ?? Promise.resolve(null),
  };

  const registry = builtInActions();
  registerWebRequestAction(registry, deps.fetch === undefined ? {} : { fetch: deps.fetch });
  registerEmailActions(registry, email, options.workspace);
  registerSmsActions(registry, sms);
  const chatModel =
    options.chatModel !== undefined
      ? options.chatModel
      : options.model === null
        ? null
        : createOllamaModel({ model: options.model });
  registerAiActions(registry, () => chatModel);
  if (options.workspace !== undefined) {
    const readers = deps.readers ?? readersOf({ workspace: options.workspace });
    registerMakePdf(registry, options.workspace);
    registerReadDocument(registry, () => chatModel, options.workspace, readers, deps.listener);
  }
  const mcp = deps.fetch === undefined ? {} : { fetch: deps.fetch };
  registerAgentAction(registry, () => chatModel, mcp);
  closeBrokenRuns(ctx);
  registerAppActions(registry, deps.fetch === undefined ? {} : { fetch: deps.fetch });
  registry
    .addNeed(
      ['send_email', 'send_survey', 'invoice_accepted_quote', 'remind_unpaid_invoices'],
      (c) => (sendingBox(c) === null ? 'Connect your mailbox in Settings > Connections' : null),
    )
    .addNeed(['send_sms'], (c) =>
      getSmsAccount(c) === null ? 'Connect your Twilio account in Settings > Connections' : null,
    );

  const portal = () =>
    pushPortal(ctx, {
      fetch: fetchImpl,
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    });

  const state = new Map<
    JobName,
    { lastRun: string | null; lastError: string | null; busy: boolean }
  >(
    (Object.keys(JOBS) as JobName[]).map((n) => [
      n,
      { lastRun: null, lastError: null, busy: false },
    ]),
  );

  const liveLinks = createLiveLinks(
    ctx,
    deps.openLive === undefined ? {} : { open: deps.openLive },
  );

  const hookReplies = createHookReplies({
    ctx,
    registry,
    fetch: fetchImpl,
    onError: (error) => options.onError?.('relay', error),
  });

  const slackChat = createSlackChat(ctx, {
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.openLive === undefined ? {} : { open: deps.openLive }),
  });
  /** With lighter work, the AI only answers people: its own guesses wait. */
  const spare = () => !reachSettings(ctx).light;

  const active: Record<JobName, () => boolean> = {
    automations: () => true,
    awake: () => true,
    receipts: () => true,
    promises: () => true,
    night: () => nightSettings(ctx).on,
    rehearsal: () => chatModel !== null && aiStopped(ctx) === null && spare(),
    mailbox: () => listMailboxes(ctx).some((m) => readMailbox(ctx, m.id)?.imap != null),
    relay: () => getRelayConnection(ctx) !== null,
    stripe: () => stripeStatus(ctx).connected,
    invoices: () => true,
    scores: () => true,
    bookings: () =>
      sendingBox(ctx) !== null ||
      getCalendarFeeds(ctx).length > 0 ||
      getSmsAccount(ctx) !== null ||
      hasOutsidePlace(ctx),
    service: () => true,
    publish: () => getRelayConnection(ctx) !== null,
    refusals: () => bulkMailbox(ctx) !== null,
    digest: () => sendingBox(ctx) !== null,
    backup: () => options.workspace !== undefined,
    safeCopy: () =>
      options.workspace !== undefined && awayBackupStatus(ctx, options.workspace) !== null,
    dataFiles: () => options.workspace !== undefined && dataExportStatus(ctx).settings !== null,
    webhooks: () => true,
    logs: () => hasLogTargets(ctx),
    rates: () => ratesAutoUpdate(ctx),
    feeds: () => hasFeeds(ctx),
    shops: () => hasShops(ctx),
    social: () =>
      hasPostsToSend(ctx) || hasPostsToCount(ctx) || readsSocialInbox(ctx) || readsMetaLeads(ctx),
    discord: () => readsDiscord(ctx),
    live: () => liveLinks.busy() || listLiveLinks(ctx).some((l) => l.active),
    places: () => addressLookupOn(ctx),
    companies: () => hasWatchDue(ctx),
    details: () => true,
    agents: () => hasScheduledAgents(ctx),
    answers: () => getRelayConnection(ctx) !== null,
    texts: () => getSmsAccount(ctx) !== null,
    calls: () => getSmsAccount(ctx) !== null && phoneSettings(ctx).twilio !== null,
    voicemails: () => true,
    moods: () => chatModel !== null && ticketMoodOn(ctx) && aiStopped(ctx) === null && spare(),
    updates: () => options.updates?.looks === true,
    reach: () => reachSettings(ctx).slack || slackChat.busy() || reachWaiting(ctx),
  };

  // Two jobs send chat replies; one after the other, so none goes out twice.
  let sending: Promise<unknown> = Promise.resolve();
  const sendReplies = () => {
    const push = () => pushChatReplies(ctx, fetchImpl, options.workspace);
    const next = sending.then(push, push);
    sending = next;
    return next;
  };

  /** What went wrong with each mailbox last time. */
  const mailProblems = new Map<string, string | null>();

  const phoneWork = createPhoneWork(ctx, {
    fetch: deps.fetch,
    listener: deps.listener,
    workspace: options.workspace,
    model: () => (spare() ? chatModel : null),
    registry,
    sms,
  });
  const work: Record<JobName, () => Promise<unknown>> = {
    automations: () => tick(ctx, registry),
    mailbox: async () => {
      const wrong: string[] = [];
      const boxes = listMailboxes(ctx);
      for (const box of boxes) {
        const saved = readMailbox(ctx, box.id);
        if (saved?.imap == null) continue;
        try {
          const account = await withKey(ctx, saved);
          if (account.imap === null) continue;
          const result = await check(ctx, account.imap, {
            newMailTickets: account.newMailTickets,
            ...(account.newMailContacts === undefined
              ? {}
              : { newMailContacts: account.newMailContacts }),
            ...(boxes.length === 1 ? {} : { mailboxId: box.id }),
            ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
            ...(box.saveFrom === null || box.savingSince === null
              ? {}
              : {
                  save: {
                    mailboxId: box.id,
                    ownerId: box.userId,
                    from: box.saveFrom,
                    since: box.savingSince,
                  },
                }),
          });
          mailProblems.set(
            box.id,
            result.noSentFolder === true
              ? 'No folder with sent email was found, so only received email is saved.'
              : null,
          );
        } catch (error) {
          // One mailbox with a wrong password must not keep the others waiting.
          mailProblems.set(box.id, message(error));
          wrong.push(boxes.length === 1 ? message(error) : `${box.name}: ${message(error)}`);
        }
      }
      if (wrong.length > 0) throw new Error(wrong.join(' '));
    },
    relay: async () => {
      hookReplies.sync();
      const before = latestPortalNews(ctx);
      // Before too: the first time, it tells texts from before the inbox had them from new ones.
      takeTextsIn(ctx);
      await pullRelay(ctx, fetchImpl);
      takeTextsIn(ctx);
      // What customers just did shows on their own page at once.
      if (latestPortalNews(ctx) !== before) void runJob('publish');
      await sendReplies();
      void runJob('answers'); // Visitors who just wrote don't wait for its next turn.
      // Form entries just collected may be waiting for their confirm email (double opt-in).
      if (sendingBox(ctx) !== null) {
        await sendOptInEmails(ctx, email);
        // Codes for people who are signing, and copies of what was signed.
        await sendSignatureMail(ctx, email, fetchImpl);
      }
      await answerAiVisitors(ctx, sendingBox(ctx) === null ? null : email, fetchImpl);
      await publishAiDoor(ctx, fetchImpl);
      await runPartners(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch });
    },
    stripe: async () => {
      const done = await syncStripePayments(ctx, fetchImpl);
      const mail = sendingBox(ctx) === null ? null : email;
      const cards = await runCardPayments(ctx, mail, fetchImpl);
      const online = await syncOnlinePayments(ctx, mail, fetchImpl);
      const fees = await runBookingCards(ctx, mail, fetchImpl);
      const problems = [...cards.problems, ...online.problems, ...fees.problems];
      if (problems.length > 0) throw new SamError('CONFLICT', problems.join(' '));
      return done;
    },
    invoices: async () => {
      await billRecurringInvoices(ctx, sendingBox(ctx) === null ? null : email);
      checkOverdueInvoices(ctx);
      expireQuotes(ctx);
      chargeLateFees(ctx);
    },
    bookings: async () => {
      if (getCalendarFeeds(ctx).length > 0) await syncBusyTimes(ctx, deps.fetch);
      // A calendar that does not answer never holds up the emails; its problem is told after.
      const away: unknown = !hasOutsidePlace(ctx)
        ? null
        : await syncOutside(ctx, { fetch: fetchImpl }).then(
            () => null,
            (error: unknown) => error,
          );
      const mail = sendingBox(ctx) === null ? null : email;
      // Before the emails: whoever gets a time from the waiting list hears it now.
      const filled = fillWaits(ctx).length;
      if (mail !== null) await sendWithdrawalReceipts(ctx, mail);
      if (mail !== null) await sendBookingEmails(ctx, mail);
      await sendBookingReminders(ctx, {
        email: mail,
        sms: getSmsAccount(ctx) === null ? null : sms,
      });
      await tellAboutVisits(ctx, {
        email: mail,
        sms: getSmsAccount(ctx) === null ? null : sms,
      });
      if (mail !== null) await sendReviewRequests(ctx, mail);
      if (mail !== null) await remindPacks(ctx, mail);
      if (mail !== null) await sendGiftCards(ctx, mail);
      const papers = mail === null ? null : await sendBookingPapers(ctx, mail, fetchImpl);
      if (filled > 0) void runJob('publish');
      if (papers !== null && papers.problems.length > 0) {
        throw new SamError('CONFLICT', papers.problems.join(' '));
      }
      if (away !== null) throw away as Error;
    },
    service: () => {
      openRecurringTickets(ctx);
      remindGuests(ctx);
      checkServiceTargets(ctx);
      warnWhoWaits(ctx);
      remindClockOut(ctx);
      takeDueReminders(ctx);
      clearOldAiQuestions(ctx);
      tidyAiVisitors(ctx);
      return Promise.resolve();
    },
    publish: async () => {
      await publishLandingPages(ctx, fetchImpl);
      await publishPopups(ctx, fetchImpl);
      await publishReviews(ctx, fetchImpl);
      await publishHelperJobs(ctx, fetchImpl);
      // Pages without a pay link still go out; what went wrong is said at the end.
      const payLinks = await preparePayLinks(ctx, fetchImpl).then(
        () => null,
        (error: unknown) => error,
      );
      await publishFormStates(ctx, fetchImpl);
      await publishOwnSurveys(ctx, fetchImpl);
      await publishHelpCentre(ctx, fetchImpl);
      await publishChatAi(ctx, fetchImpl);
      await publishBookingPages(ctx, fetchImpl);
      await publishStatusPage(ctx, fetchImpl);
      if (options.workspace !== undefined) {
        await publishFileLinks(ctx, options.workspace, fetchImpl);
      }
      await publishQuotePages(ctx, fetchImpl);
      await publishDocumentPages(ctx, fetchImpl);
      await publishWithdrawPage(ctx, fetchImpl);
      await publishSignatures(ctx, fetchImpl);
      // Last: an older relay refuses files and plans, which must not hold up the rest.
      await portal();
      if (payLinks !== null) throw payLinks as Error;
    },
    scores: () => {
      recomputeScores(ctx);
      checkStuckDeals(ctx);
      checkAssetRenewals(ctx);
      checkContracts(ctx);
      checkNumbers(ctx);
      makeRenewalDeals(ctx);
      expirePoints(ctx);
      offerOpenCopy(ctx);
      return Promise.resolve();
    },
    refusals: async () => {
      const bulk = bulkMailbox(ctx);
      const box = bulk === null ? null : readMailbox(ctx, bulk.mailboxId);
      if (box?.stream === undefined || box.smtp.auth.type !== 'password') return;
      const account = { token: box.smtp.auth.password, stream: box.stream };
      await takePostmarkRefusals(ctx, account, fetchImpl);
    },
    digest: async () => {
      try {
        await sendDigest(ctx, email);
      } finally {
        await sendDueReports(ctx, email);
      }
    },
    backup: () => {
      if (options.workspace !== undefined) {
        autoBackup(ctx, options.workspace);
        lockBackups(options.workspace);
        retentionIfDue(ctx, options.workspace);
      }
      return Promise.resolve();
    },
    safeCopy: () => {
      if (options.workspace !== undefined) copyAwayIfDue(ctx, options.workspace);
      return Promise.resolve();
    },
    dataFiles: async () => {
      if (options.workspace !== undefined && dataExportDue(ctx)) {
        await exportDataNow(ctx, options.workspace);
      }
    },
    webhooks: () => runOutgoingWebhooks(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    logs: () => sendLogs(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    rates: () => refreshRatesIfDue(ctx, fetchImpl),
    discord: () => checkDiscord(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    live: () => liveLinks.sync(),
    reach: async () => {
      await slackChat.sync();
      await answerReach(ctx, { model: chatModel, registry, sms, slack: slackChat.send() });
    },
    feeds: () => checkFeeds(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    shops: async () => {
      const shopDeps = deps.fetch === undefined ? {} : { fetch: deps.fetch };
      const { fresh, problems } = await syncShops(ctx, shopDeps);
      if (sendingBox(ctx) !== null) await sendBasketEmails(ctx, email, fresh);
      if (problems.length > 0) throw new Error(problems.join('; '));
    },
    social: async () => {
      // What goes wrong is told where people look for it: with the post, account or form.
      const social = deps.fetch === undefined ? {} : { fetch: deps.fetch };
      const { workspace } = options;
      await publishDuePosts(ctx, { ...social, ...(workspace === undefined ? {} : { workspace }) });
      await checkSocialInbox(ctx, social);
      await checkMetaLeads(ctx, social);
      await countPosts(ctx, social);
    },
    places: () => lookUpNextPlace(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    companies: () =>
      checkWatchedCompanies(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    details: async () => {
      keepDetailsCurrent(ctx, registry);
      if (chatModel !== null && spare())
        await progressFromEmails(ctx, { model: chatModel, registry });
    },
    agents: () => runDueAgents(ctx, { model: chatModel, registry, mcp }),
    answers: async () => {
      await answerChats(ctx, chatModel);
      await sendReplies();
      if (options.workspace !== undefined) {
        await collectChatFiles(ctx, options.workspace, fetchImpl);
        const { saved, refused } = await collectPortalUploads(ctx, options.workspace, fetchImpl);
        if (saved + refused > 0) await portal();
        await collectFormFiles(ctx, options.workspace, fetchImpl);
        await collectHelperPhotos(ctx, options.workspace, fetchImpl);
      }
      if (chatModel !== null && getAiAnswers(ctx).translate && aiStopped(ctx) === null && spare()) {
        await translateChats(ctx, chatModel);
      }
    },
    texts: async () => {
      await sendDueTexts(ctx, sms);
      await checkTextDeliveries(ctx, sms);
      if (options.workspace !== undefined) await collectTextFiles(ctx, options.workspace, sms);
      // Last: the AI takes its time, and texts to a list should not wait for it.
      await answerTexts(ctx, chatModel, sms);
    },
    calls: phoneWork.calls,
    voicemails: phoneWork.voicemails,
    moods: async () => {
      if (chatModel !== null) await readNextTicketMood(ctx, chatModel);
    },
    updates: () => options.updates?.daily() ?? Promise.resolve(),
    promises: () => {
      findPromises(ctx);
      return Promise.resolve();
    },
    night: async () => {
      const free = { power: true, quiet: true };
      const around = (await options.night?.around()) ?? free;
      // Somebody may sit down at the Mac while the AI reads: look again every few seconds.
      const look = setInterval(() => void options.night?.around(), 4000);
      try {
        await nightStep(ctx, aiStopped(ctx) === null ? chatModel : null, around);
      } finally {
        clearInterval(look);
      }
    },
    rehearsal: async () => {
      if (chatModel === null) return;
      retestRehearsal(ctx, chatModel.name);
      await rehearseNext(ctx, chatModel);
    },
    receipts: () => {
      signReceipts(ctx, { daily: true });
      return Promise.resolve();
    },
    awake: () => {
      noteAwake(ctx);
      const failing = (Object.keys(JOBS) as JobName[]).filter(
        (name) => active[name]() && (state.get(name)?.lastError ?? null) !== null,
      );
      morningCheck(
        ctx,
        failing.map((name) => JOBS[name].label),
      );
      return Promise.resolve();
    },
  };

  const report =
    options.onError ??
    ((job: JobName, error: unknown) => {
      process.stderr.write(`${JOBS[job].label}: ${message(error)}\n`);
    });

  async function runJob(name: JobName): Promise<void> {
    const s = state.get(name);
    if (s === undefined || s.busy || !active[name]()) return;
    s.busy = true;
    try {
      await doing(name, null, () => work[name]());
      s.lastError = null;
    } catch (error) {
      s.lastError = message(error);
      report(name, error);
    } finally {
      s.lastRun = new Date().toISOString();
      s.busy = false;
    }
  }

  const timers: NodeJS.Timeout[] = [];

  // ---- The local AI ----
  const ollama = deps.ollama ?? {};
  let download: AiState['download'] = null;
  const engine = options.engine ?? null;
  async function aiStatus(): Promise<AiState> {
    const other = otherEngineStatus(ctx);
    const own = await ownAiStatus();
    return other.on
      ? { ...own, ready: true, unavailable: null, model: other.model, elsewhere: other.address }
      : own;
  }
  async function ownAiStatus(): Promise<AiState> {
    if (engine !== null) {
      const e = engine.status();
      return {
        name: SAM_AI_NAME,
        engine: 'builtin',
        downloadBytes: e.downloadBytes,
        unavailable: e.unavailable,
        running: e.running,
        version: null,
        models: e.downloaded && options.model !== null ? [options.model] : [],
        model: options.model,
        ready: e.downloaded,
        download: e.download,
        ollamaDownloadUrl: 'https://ollama.com/download',
        elsewhere: null,
      };
    }
    const status = await ollamaStatus(ollama);
    return {
      name: SAM_AI_NAME,
      engine: 'ollama',
      downloadBytes: null,
      unavailable: null,
      ...status,
      model: options.model,
      ready:
        status.running &&
        options.model !== null &&
        status.models.some((m) => m === options.model || m === `${options.model ?? ''}:latest`),
      download,
      ollamaDownloadUrl: 'https://ollama.com/download',
      elsewhere: null,
    };
  }

  /** Signs in first, so a wrong password is caught now and not at the first send. */
  async function tryOut(config: SmtpConfig): Promise<void> {
    const transport = makeSmtp(config);
    try {
      await transport.verify();
    } catch (error) {
      throw new SamError('VALIDATION', message(error), { cause: error });
    } finally {
      transport.close();
    }
  }

  async function signIn(c: Ctx, input: unknown, id = MAIN_MAILBOX): Promise<{ email: string }> {
    const mailbox =
      typeof input === 'object' && input !== null && 'accountId' in input
        ? mailboxFromAccount(c, input)
        : mailboxFromInput(input as MailboxInput);
    const { user } = mailbox.smtp;
    if (id !== MAIN_MAILBOX) {
      // It sends from its own address, so the sign-in has to be one.
      if (normalizeEmail(user) === null) {
        throw new SamError('VALIDATION', 'Type the whole email address of this mailbox');
      }
      const same = listMailboxes(c).find(
        (m) => m.id !== id && m.email?.toLowerCase() === user.toLowerCase(),
      );
      if (same !== undefined) {
        throw new SamError('CONFLICT', `${user} is already connected as “${same.name}”`);
      }
    }
    await tryOut((await withKey(c, mailbox)).smtp);
    const chosen = readMailbox(c, id)?.newMailContacts;
    writeMailbox(c, id, {
      ...mailbox,
      ...(chosen === undefined ? {} : { newMailContacts: chosen }),
    });
    mailProblems.delete(id);
    return { email: user };
  }

  const connections: Connections = {
    status: (c) => {
      const account = getSmsAccount(c);
      const mailboxes = listMailboxes(c).map((box): MailboxStatus => {
        const saved = readMailbox(c, box.id);
        const address = box.id === MAIN_MAILBOX ? getSettings(c)?.fromEmail : box.email;
        return {
          ...box,
          server: saved === null ? '' : serverName(saved),
          readsReplies: saved !== null && saved.imap !== null,
          newMailTickets: saved?.newMailTickets === true,
          newMailContacts: saved?.newMailContacts ?? saved?.newMailTickets === true,
          logAddress: saved?.imap == null || address == null ? null : logAddress(address),
          problem: mailProblems.get(box.id) ?? null,
        };
      });
      const mailbox = mailboxes.find((m) => m.id === MAIN_MAILBOX);
      return {
        mailbox:
          mailbox?.email == null
            ? { connected: false }
            : {
                connected: true,
                email: mailbox.email,
                server: mailbox.server,
                readsReplies: mailbox.readsReplies,
                newMailTickets: mailbox.newMailTickets,
                newMailContacts: mailbox.newMailContacts,
              },
        mailboxes,
        texts:
          account === null
            ? { connected: false }
            : { connected: true, from: account.from, whatsapp: account.whatsappFrom !== undefined },
        stripe: stripeStatus(c),
        relay: { connected: getRelayConnection(c) !== null },
        jobs: (Object.keys(JOBS) as JobName[]).map((name) => {
          const s = state.get(name);
          return {
            name,
            label: JOBS[name].label,
            active: active[name](),
            lastRun: s?.lastRun ?? null,
            lastError: s?.lastError ?? null,
          };
        }),
      };
    },
    saveMailbox: signIn,
    addMailbox: async (c, input, about) => {
      const first = listMailboxes(c).length === 0;
      const id = first ? MAIN_MAILBOX : c.newId();
      const { email: address } = await signIn(c, input, id);
      try {
        updateMailbox(c, id, { ...about, name: about.name ?? address });
      } catch (error) {
        forgetMailbox(c, id);
        throw error;
      }
      return { id, email: address };
    },
    addMailService: async (c, input) => {
      if (listMailboxes(c).length === 0) {
        throw new SamError('CONFLICT', 'Connect your normal mailbox first: answers come in there');
      }
      const { box, name } = await mailServiceFrom(input, fetchImpl);
      await tryOut(box.smtp);
      // Starting again with the same service replaces its sign-in and keeps how far it is.
      const id = bulkMailbox(c)?.mailboxId ?? c.newId();
      c.db.transaction(() => {
        writeMailbox(c, id, box);
        updateMailbox(c, id, { name });
        setBulkMailbox(c, id);
      })();
      hangUp(id);
    },
    removeMailbox: (c, id = MAIN_MAILBOX) => {
      forgetMailbox(c, id);
      mailProblems.delete(id);
      hangUp(id);
    },
    setNewMailContacts: (c, on, id = MAIN_MAILBOX) => {
      const mailbox = readMailbox(c, id);
      if (mailbox === null) throw new SamError('CONFLICT', 'Connect your mailbox first');
      writeMailbox(c, id, { ...mailbox, newMailContacts: on });
      return { on };
    },
    mailServer: (c) => {
      const smtpAccount = sendingBox(c)?.account.smtp;
      return (
        smtpAccount?.host ??
        (smtpAccount?.preset === undefined ? '' : SMTP_PRESETS[smtpAccount.preset].host)
      );
    },
    saveTexts: (c, input) => ({ from: saveSmsAccount(c, input as SmsAccount).from }),
    saveStripe: (c, input) => saveStripeAccount(c, input as StripeAccount),
    aiStatus,
    aiDownload: async () => {
      const model = options.model;
      if (model === null) throw new SamError('CONFLICT', 'The local AI is turned off');
      if (engine !== null) {
        engine.download();
        return aiStatus();
      }
      const status = await ollamaStatus(ollama);
      if (!status.running) {
        throw new SamError('CONFLICT', 'Ollama is not running. Install or open Ollama first.');
      }
      if (download !== null && download.error === null && download.percent !== 100) {
        return aiStatus();
      }
      download = { model, status: 'starting', percent: 0, error: null };
      const current = download;
      void pullModel(
        model,
        (p) => {
          current.status = p.status;
          if (p.percent !== null) current.percent = p.percent;
        },
        ollama,
      )
        .then(() => {
          current.status = 'done';
          current.percent = 100;
        })
        .catch((error: unknown) => {
          current.error = message(error);
        });
      return aiStatus();
    },
  };

  return {
    registry,
    email,
    sms,
    connections,
    runJob,
    start: (startOptions = {}) => {
      for (const name of Object.keys(JOBS) as JobName[]) {
        const every = startOptions.everyMs?.[name] ?? JOBS[name].everyMs;
        timers.push(
          setTimeout(
            () => {
              void runJob(name);
              timers.push(setInterval(() => void runJob(name), every));
            },
            startOptions.firstRunMs ?? Math.min(every, 5_000),
          ),
        );
      }
    },
    stop: () => {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
      for (const id of [...smtp.keys()]) hangUp(id);
      liveLinks.stop();
      hookReplies.stop();
      slackChat.stop();
    },
  };
}

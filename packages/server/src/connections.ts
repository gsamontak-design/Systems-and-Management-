import { z } from 'zod';
import {
  checkMailbox as realCheckMailbox,
  createSmtpTransport,
  createTwilioTransport,
  IMAP_PRESETS,
  SMTP_PRESETS,
  type ImapConfig,
  type SmtpConfig,
  type SmtpPreset,
} from '@sam/channels';
import {
  ratesAutoUpdate,
  refreshRatesIfDue,
  autoBackup,
  billRecurringInvoices,
  openRecurringTickets,
  builtInActions,
  checkFeeds,
  hasFeeds,
  checkOverdueInvoices,
  checkServiceTargets,
  expireQuotes,
  chargeLateFees,
  makeRenewalDeals,
  publishQuotePages,
  getCalendarFeeds,
  publishBookingPages,
  publishHelpCentre,
  publishLandingPages,
  publishPopups,
  remindGuests,
  publishPortal,
  publishStatusPage,
  publishFileLinks,
  sendBookingEmails,
  sendBookingReminders,
  sendReviewRequests,
  publishFormStates,
  sendOptInEmails,
  syncBusyTimes,
  getRelayConnection,
  getSmsAccount,
  ollamaStatus,
  parseInput,
  pullModel,
  pullRelay,
  pushChatReplies,
  aiStopped,
  answerChats,
  collectChatFiles,
  getAiAnswers,
  publishChatAi,
  translateChats,
  readSecret,
  recomputeScores,
  runOutgoingWebhooks,
  checkAssetRenewals,
  clearOldAiQuestions,
  checkContracts,
  awayBackupStatus,
  copyAwayIfDue,
  retentionIfDue,
  checkStuckDeals,
  sendDigest,
  sendDueReports,
  takeDueReminders,
  registerEmailActions,
  registerAiActions,
  registerAgentAction,
  closeBrokenRuns,
  hasScheduledAgents,
  runDueAgents,
  registerAppActions,
  createOllamaModel,
  type ChatModel,
  type Dns,
  registerSmsActions,
  registerWebRequestAction,
  saveSecret,
  saveSmsAccount,
  saveStripeAccount,
  SamError,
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

/**
 * The business's own accounts (mailbox, Twilio, Stripe), the local AI's setup, and the work
 * SAM does in the background while it is open. Passwords and keys are kept encrypted in the
 * workspace database (see core/src/security/secretBox.ts) and never sent back to the screens.
 */

const MAILBOX_KEY = 'mailbox_account';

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

interface StoredMailbox {
  smtp: SmtpConfig;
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

function readMailbox(ctx: Ctx): StoredMailbox | null {
  const saved = readSecret(ctx, MAILBOX_KEY);
  return saved === null ? null : (JSON.parse(saved) as StoredMailbox);
}

function writeMailbox(ctx: Ctx, value: StoredMailbox | null): void {
  if (value === null) {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(MAILBOX_KEY);
    return;
  }
  saveSecret(ctx, MAILBOX_KEY, JSON.stringify(value));
}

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
  texts: { connected: false } | { connected: true; from: string; whatsapp: boolean };
  stripe: { connected: false } | { connected: true; live: boolean };
  relay: { connected: boolean };
  jobs: JobState[];
}

/** What the app API needs from the running app to set up accounts and the AI. */
export interface Connections {
  status: (ctx: Ctx) => ConnectionStatus;
  saveMailbox: (ctx: Ctx, input: unknown) => Promise<{ email: string }>;
  removeMailbox: (ctx: Ctx) => void;
  /** Turns "new people who email us become contacts" on or off. */
  setNewMailContacts: (ctx: Ctx, on: boolean) => { on: boolean };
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
  /** How domain records are looked up (tests). */
  dns?: Dns;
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
  digest: { label: 'Weekly summary and scheduled reports', everyMs: 300_000 },
  backup: { label: 'Daily backup', everyMs: 3_600_000 },
  safeCopy: { label: 'Copy to another place', everyMs: 3_600_000 },
  webhooks: { label: 'Outgoing webhooks', everyMs: 15_000 },
  rates: { label: 'Daily exchange rates', everyMs: 3_600_000 },
  feeds: { label: 'Feeds that start automations', everyMs: 60_000 },
  agents: { label: 'AI agents with a schedule', everyMs: 60_000 },
  answers: { label: 'AI answers, files and translations in website chat', everyMs: 15_000 },
} as const;
export type JobName = keyof typeof JOBS;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

  let smtp: { key: string; transport: ReturnType<typeof createSmtpTransport> } | null = null;
  const email: EmailTransport = {
    send: async (outgoing) => {
      const mailbox = readMailbox(ctx);
      if (mailbox === null) {
        throw new Error('Connect your mailbox in Settings > Connections to send email.');
      }
      const key = JSON.stringify(mailbox.smtp);
      if (smtp?.key !== key) {
        smtp?.transport.close();
        smtp = { key, transport: makeSmtp(mailbox.smtp) };
      }
      return smtp.transport.send(outgoing);
    },
  };
  const sms: SmsTransport = {
    send: async (outgoing) => {
      const account = getSmsAccount(ctx);
      if (account === null) {
        throw new Error('Connect your Twilio account in Settings > Connections to send texts.');
      }
      return makeSms(account).send(outgoing);
    },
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
  const mcp = deps.fetch === undefined ? {} : { fetch: deps.fetch };
  registerAgentAction(registry, () => chatModel, mcp);
  closeBrokenRuns(ctx);
  registerAppActions(registry, deps.fetch === undefined ? {} : { fetch: deps.fetch });
  registry
    .addNeed(
      ['send_email', 'send_survey', 'invoice_accepted_quote', 'remind_unpaid_invoices'],
      (c) => (readMailbox(c) === null ? 'Connect your mailbox in Settings > Connections' : null),
    )
    .addNeed(['send_sms'], (c) =>
      getSmsAccount(c) === null ? 'Connect your Twilio account in Settings > Connections' : null,
    );

  const state = new Map<
    JobName,
    { lastRun: string | null; lastError: string | null; busy: boolean }
  >(
    (Object.keys(JOBS) as JobName[]).map((n) => [
      n,
      { lastRun: null, lastError: null, busy: false },
    ]),
  );

  const active: Record<JobName, () => boolean> = {
    automations: () => true,
    mailbox: () => readMailbox(ctx)?.imap != null,
    relay: () => getRelayConnection(ctx) !== null,
    stripe: () => stripeStatus(ctx).connected,
    invoices: () => true,
    scores: () => true,
    bookings: () =>
      readMailbox(ctx) !== null || getCalendarFeeds(ctx).length > 0 || getSmsAccount(ctx) !== null,
    service: () => true,
    publish: () => getRelayConnection(ctx) !== null,
    digest: () => readMailbox(ctx) !== null,
    backup: () => options.workspace !== undefined,
    safeCopy: () =>
      options.workspace !== undefined && awayBackupStatus(ctx, options.workspace) !== null,
    webhooks: () => true,
    rates: () => ratesAutoUpdate(ctx),
    feeds: () => hasFeeds(ctx),
    agents: () => hasScheduledAgents(ctx),
    answers: () => getRelayConnection(ctx) !== null,
  };

  // Two jobs send chat replies; one after the other, so none goes out twice.
  let sending: Promise<unknown> = Promise.resolve();
  const sendReplies = () => {
    const push = () => pushChatReplies(ctx, fetchImpl, options.workspace);
    const next = sending.then(push, push);
    sending = next;
    return next;
  };

  const work: Record<JobName, () => Promise<unknown>> = {
    automations: () => tick(ctx, registry),
    mailbox: async () => {
      const mailbox = readMailbox(ctx);
      if (mailbox?.imap == null) return;
      await check(ctx, mailbox.imap, {
        newMailTickets: mailbox.newMailTickets,
        ...(mailbox.newMailContacts === undefined
          ? {}
          : { newMailContacts: mailbox.newMailContacts }),
      });
    },
    relay: async () => {
      await pullRelay(ctx, fetchImpl);
      await sendReplies();
      void runJob('answers'); // Visitors who just wrote don't wait for its next turn.
      // Form entries just collected may be waiting for their confirm email (double opt-in).
      if (readMailbox(ctx) !== null) await sendOptInEmails(ctx, email);
    },
    stripe: () => syncStripePayments(ctx, fetchImpl),
    invoices: async () => {
      await billRecurringInvoices(ctx, readMailbox(ctx) === null ? null : email);
      checkOverdueInvoices(ctx);
      expireQuotes(ctx);
      chargeLateFees(ctx);
    },
    bookings: async () => {
      if (getCalendarFeeds(ctx).length > 0) await syncBusyTimes(ctx, deps.fetch);
      const mail = readMailbox(ctx) === null ? null : email;
      if (mail !== null) await sendBookingEmails(ctx, mail);
      await sendBookingReminders(ctx, {
        email: mail,
        sms: getSmsAccount(ctx) === null ? null : sms,
      });
      if (mail !== null) await sendReviewRequests(ctx, mail);
    },
    service: () => {
      openRecurringTickets(ctx);
      remindGuests(ctx);
      checkServiceTargets(ctx);
      takeDueReminders(ctx);
      clearOldAiQuestions(ctx);
      return Promise.resolve();
    },
    publish: async () => {
      await publishLandingPages(ctx, fetchImpl);
      await publishPopups(ctx, fetchImpl);
      await publishFormStates(ctx, fetchImpl);
      await publishHelpCentre(ctx, fetchImpl);
      await publishChatAi(ctx, fetchImpl);
      await publishBookingPages(ctx, fetchImpl);
      await publishPortal(ctx, fetchImpl);
      await publishStatusPage(ctx, fetchImpl);
      if (options.workspace !== undefined) {
        await publishFileLinks(ctx, options.workspace, fetchImpl);
      }
      await publishQuotePages(ctx, fetchImpl);
    },
    scores: () => {
      recomputeScores(ctx);
      checkStuckDeals(ctx);
      checkAssetRenewals(ctx);
      checkContracts(ctx);
      makeRenewalDeals(ctx);
      return Promise.resolve();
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
        retentionIfDue(ctx, options.workspace);
      }
      return Promise.resolve();
    },
    safeCopy: () => {
      if (options.workspace !== undefined) copyAwayIfDue(ctx, options.workspace);
      return Promise.resolve();
    },
    webhooks: () => runOutgoingWebhooks(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    rates: () => refreshRatesIfDue(ctx, fetchImpl),
    feeds: () => checkFeeds(ctx, deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    agents: () => runDueAgents(ctx, { model: chatModel, registry, mcp }),
    answers: async () => {
      await answerChats(ctx, chatModel);
      await sendReplies();
      if (options.workspace !== undefined) {
        await collectChatFiles(ctx, options.workspace, fetchImpl);
      }
      if (chatModel !== null && getAiAnswers(ctx).translate && aiStopped(ctx) === null) {
        await translateChats(ctx, chatModel);
      }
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
      await work[name]();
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
    };
  }

  const connections: Connections = {
    status: (c) => {
      const mailbox = readMailbox(c);
      const account = getSmsAccount(c);
      const server =
        mailbox === null
          ? ''
          : (mailbox.smtp.host ??
            (mailbox.smtp.preset === undefined ? '' : SMTP_PRESETS[mailbox.smtp.preset].label));
      return {
        mailbox:
          mailbox === null
            ? { connected: false }
            : {
                connected: true,
                email: mailbox.smtp.user,
                server,
                readsReplies: mailbox.imap !== null,
                newMailTickets: mailbox.newMailTickets,
                newMailContacts: mailbox.newMailContacts ?? mailbox.newMailTickets,
              },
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
    saveMailbox: async (c, input) => {
      const mailbox = mailboxFromInput(input as MailboxInput);
      // Sign in first, so a wrong password is caught now and not at the first send.
      const transport = makeSmtp(mailbox.smtp);
      try {
        await transport.verify();
      } catch (error) {
        throw new SamError('VALIDATION', message(error), { cause: error });
      } finally {
        transport.close();
      }
      const chosen = readMailbox(c)?.newMailContacts;
      writeMailbox(c, {
        ...mailbox,
        ...(chosen === undefined ? {} : { newMailContacts: chosen }),
      });
      return { email: mailbox.smtp.user };
    },
    removeMailbox: (c) => {
      writeMailbox(c, null);
      smtp?.transport.close();
      smtp = null;
    },
    setNewMailContacts: (c, on) => {
      const mailbox = readMailbox(c);
      if (mailbox === null) throw new SamError('CONFLICT', 'Connect your mailbox first');
      writeMailbox(c, { ...mailbox, newMailContacts: on });
      return { on };
    },
    mailServer: (c) => {
      const smtpAccount = readMailbox(c)?.smtp;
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
      smtp?.transport.close();
      smtp = null;
    },
  };
}

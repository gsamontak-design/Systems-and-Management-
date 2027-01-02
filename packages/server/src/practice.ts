import { constants, cpSync, existsSync, rmSync, statSync } from 'node:fs';
import {
  copyDatabase,
  createCtx,
  DATABASE_FILE,
  getSmsAccount,
  hasMailbox,
  initWorkspace,
  openWorkspaceDatabase,
  privately,
  SamError,
  saveSecret,
  saveSmsAccount,
  type ChatModel,
  type Ctx,
  type Dns,
  type Workspace,
} from '@sam/core';
import type { AppOptions } from './api.js';
import { createBackground, type Background, type ConnectionDeps } from './connections.js';

/**
 * A practice copy of SAM: the business's own data, copied into a folder of its own and served
 * under /practice/, where anything can be tried. Three things keep it harmless:
 *   - it has its own database and files, so the real ones are never written to;
 *   - every connection and key is taken out of the copy, and email and texts go to a pretend
 *     sender that only says "sent";
 *   - whatever would reach the internet is refused, even by a feature added later.
 * People sign in with their real sign-in, and see only what they may see.
 */
export interface Practice {
  status: () => { startedAt: string } | null;
  start: () => { startedAt: string };
  /** Throws the copy away. The real SAM is untouched. */
  end: () => void;
  /** The open copy, or null when there is none. */
  open: () => { ctx: Ctx; app: AppOptions } | null;
  /** Closes it, keeping it for next time. */
  close: () => void;
}

/** What makes no sense in a copy: connections, keys, backups and people's sign-ins. */
export const NOT_IN_PRACTICE = new Set(
  `savePayDetails tellPayChange setDocumentPages saveWithdrawSettings saveMailbox addMailbox addMailService setBulkMailbox checkUsTexts askHelper updateMailbox removeMailbox setNewMailContacts saveTexts saveStripe connectRelay saveApp removeApp testApp addAppAccount removeAppAccount
   saveDiscordBot removeDiscordBot addDiscordChannel removeDiscordChannel addLiveLink switchLiveLink removeLiveLink
   createApiKey createInboundWebhook createOutgoingWebhook updateOutgoingWebhook testOutgoingWebhook
   saveLogTarget restartLogTarget testLogTarget
   connectApp refreshConnectedApp saveCalendarFeeds aiDownload getSpeechLanguage
   backupNow restoreBackup showRecoveryCode saveAwayBackup copyAwayNow bringBackCopy saveRetention
   saveDataExport exportDataNow makeOpenCopy shareHandover
   updates lookForUpdate downloadUpdate setAutoUpdate updateLater startUpdateFile addUpdatePart
   installUpdate
   startPractice endPractice setAddressLookup
   saveHouseKey saveMapKey saveMapSearch lookUpCompany searchBusinesses readProspect watchCompany
   webLookup saveWebSearchKey saveAiReach startReachPhone startReachSlack saveSlackChat saveOtherEngine
   createUser updateUser disableUser changePassword startTwoStep confirmTwoStep turnOffTwoStep
   resetTwoStep setTwoStepRequired startPasskey addPasskey removePasskey
   saveOwnApp removeOwnApp startOwnAccount ownAccountProgress disconnectOwnAccount
   calendarChoices saveCalendar setCalendarDetails checkCalendarNow disconnectCalendar saveZoom
   removeZoom takeZoomAttendance setCloudFilesForTeam searchCloudFiles linkCloudFile copyCloudFile
   allowOwnSignIn companyGroups compareWithGroup
   phoneNumbers startCall hangUp leaveVoicemail addVoiceMessage deleteVoiceMessage
   previewPhoneMenu publishPhoneMenu restorePhoneNumber
   connectSocial disconnectSocial setSocialInbox addGoogleLeadForm metaLeadForms addMetaLeadForm
   connectShop syncShop disconnectShop makeAddonKey stopAddonKey
   onlineFeatures relayUpdate openOutsideDoor closeOutsideDoor startPhonePairing cutOffPhone endOutsideSession
   answerOutsideAi cutOffOutsideAi
   saveAiDoor setHookReplies checkOwnAddress setOwnAddress connectAiApp stopAiConnection saveRole deleteRole setUserAccess`.split(
    /\s+/,
  ),
);

const refused = () =>
  Promise.reject(
    new SamError('CONFLICT', 'This is a practice copy, so it never connects to the internet.'),
  );

const pretend = { send: () => Promise.resolve({ providerMessageId: 'practice' }) };
const dns: Dns = { resolveTxt: refused, resolveMx: refused, resolve4: refused, resolve6: refused };
const DEPS: ConnectionDeps = {
  makeSmtp: () => ({ ...pretend, verify: () => Promise.resolve(), close: () => undefined }),
  makeSms: () => pretend,
  checkMailbox: refused,
  fetch: refused,
  dns,
};

/** Takes out every key and address the copy could reach anything with. */
function disconnect(ctx: Ctx, real: Ctx): void {
  const hadMailbox = hasMailbox(real);
  const texts = getSmsAccount(real);
  ctx.db.pragma('secure_delete = ON');
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `DELETE FROM workspace_meta WHERE key LIKE 'app:%' OR key LIKE 'mailbox_account:%' OR key LIKE 'phone:%'
           OR key LIKE 'own_app:%' OR key LIKE 'own_account:%'
           OR key IN ('mailbox_account',
           'sms_account', 'phone_menu', 'stripe_account', 'relay_connection', 'relay_private_key',
           'relay_can', 'relay_own_address',
           'calendar_feeds', 'calendar_account', 'zoom_account', 'away_backup', 'away_backup_key', 'retention',
           'data_export',
           'network_certificate', 'outside_ai_secret',
           'ai_reach', 'slack_chat_state')`,
      )
      .run();
    ctx.db
      .prepare(
        "UPDATE workspace_meta SET value = json_set(value, '$.twilio', NULL) WHERE key = 'phone_settings'",
      )
      .run();
    for (const table of [
      'phone_people',
      'sessions',
      'api_keys',
      'addon_keys',
      'inbound_webhooks',
      'outgoing_webhooks',
      'log_targets',
      'connected_apps',
      'ai_connections',
      'mailboxes',
      'own_accounts',
      'own_sign_ins',
      'outside_events',
      'reach_people',
      'reach_codes',
      'outside_doors',
      'phones',
      'outside_ai_apps',
      'social_accounts',
      'lead_forms',
    ]) {
      ctx.db.prepare(`DELETE FROM ${table}`).run();
    }
  })();
  // Made-up accounts, so sending can be practised: they only ever reach the pretend sender.
  if (hadMailbox) {
    saveSecret(
      ctx,
      'mailbox_account',
      JSON.stringify({
        smtp: {
          host: 'practice.invalid',
          user: 'practice@sample.invalid',
          auth: { type: 'password', password: 'practice' },
        },
        imap: null,
        newMailTickets: false,
      }),
    );
  }
  if (texts !== null) {
    saveSmsAccount(ctx, {
      ...texts,
      accountSid: `AC${'0'.repeat(32)}`,
      authToken: '0'.repeat(32),
    });
  }
}

export function createPractice(options: {
  ctx: Ctx;
  workspace: Workspace;
  model: string | null;
  chatModel: ChatModel | null;
  onError?: (error: unknown) => void;
  /** How often its automations move on. Default 15 seconds. */
  tickMs?: number;
}): Practice {
  const { ctx: real, workspace } = options;
  const root = workspace.path('practice');
  let now: { ctx: Ctx; app: AppOptions; background: Background; timer: NodeJS.Timeout } | null =
    null;

  const exists = () => existsSync(`${root}/${DATABASE_FILE}`);

  function open() {
    if (now !== null || !exists()) return now;
    const own = initWorkspace(root, { name: 'Practice' });
    const ctx = createCtx(openWorkspaceDatabase(own));
    const model = options.chatModel === null ? null : privately(ctx, options.chatModel);
    const background = createBackground(ctx, {
      model: options.model,
      chatModel: model,
      deps: DEPS,
      workspace: own,
      onError: (_job, error) => options.onError?.(error),
    });
    const timer = setInterval(() => {
      // Only what works on the copy itself: no mailbox, relay, feeds or backups.
      for (const job of ['automations', 'invoices', 'service', 'scores', 'texts'] as const) {
        void background.runJob(job);
      }
    }, options.tickMs ?? 15_000);
    timer.unref();
    now = {
      ctx,
      background,
      timer,
      app: {
        model,
        registry: background.registry,
        channels: { email: background.email, sms: background.sms },
        connections: background.connections,
        workspace: own,
        fetch: refused,
        dns,
        practiceOf: real,
      },
    };
    return now;
  }

  function close(): void {
    if (now === null) return;
    clearInterval(now.timer);
    now.background.stop();
    now.ctx.db.close();
    now = null;
  }

  const status = () =>
    exists() ? { startedAt: statSync(`${root}/sam.workspace.json`).birthtime.toISOString() } : null;

  function end(): void {
    close();
    rmSync(root, { recursive: true, force: true });
  }

  return {
    status,
    open,
    close,
    end,
    start: () => {
      if (exists()) throw new SamError('CONFLICT', 'There is already a practice copy');
      end();
      try {
        const own = initWorkspace(root, { name: 'Practice' });
        const file = own.path(DATABASE_FILE);
        copyDatabase(real.db, file);
        cpSync(workspace.path('files'), own.path('files'), {
          recursive: true,
          // Shares the bytes on a Mac's own disk, so it takes no time or room.
          mode: constants.COPYFILE_FICLONE,
        });
        const copy = createCtx(openWorkspaceDatabase(own));
        try {
          disconnect(copy, real);
        } finally {
          copy.db.close();
        }
      } catch (error) {
        // Half a copy could still hold a connection: never leave one.
        end();
        throw error;
      }
      return status() ?? { startedAt: real.now().toISOString() };
    },
  };
}

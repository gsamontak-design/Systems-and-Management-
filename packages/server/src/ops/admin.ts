import { z } from 'zod';
import {
  addStarterScoreRules,
  API_PARTS,
  appConnections,
  backupNow,
  listBackups,
  pendingRestore,
  stageRestore,
  removeAppConnection,
  saveAppConnection,
  sendAppMessage,
  createApiKey,
  createInboundWebhook,
  createOutgoingWebhook,
  deleteOutgoingWebhook,
  listOutgoingWebhooks,
  listWebhookDeliveries,
  setOutgoingWebhookDisabled,
  testOutgoingWebhook,
  updateOutgoingWebhook,
  getDigestSettings,
  getRelayConnection,
  hookRepliesOn,
  setHookReplies,
  checkOwnAddress,
  clearOwnAddress,
  setOwnAddress,
  saveDigestSettings,
  sendDigest,
  listApiKeys,
  listInboundWebhooks,
  relayPublicBaseUrl,
  relaySetupRequest,
  revokeApiKey,
  SamError,
  saveRelayConnection,
  setInboundWebhookDisabled,
  type Ctx,
} from '@sam/core';
import { EXAMPLES } from '../publicApi/examples.js';
import { PER_MINUTE } from '../publicApi/limit.js';
import { as, bool, checked, obj, str, workspaceOf, type Args, type Operation } from '../opkit.js';

const relayInput = z.union([
  z
    .object({ url: z.url({ protocol: /^https?$/ }), adminToken: z.string().min(32).max(500) })
    .strict(),
  z
    .object({
      url: z.url({ protocol: /^https?$/ }),
      siteId: z.string().min(1),
      pullKey: z.string().min(1),
    })
    .strict(),
]);

function relayStatus(c: Ctx) {
  const conn = getRelayConnection(c);
  return conn === null
    ? { connected: false as const }
    : {
        connected: true as const,
        url: conn.url,
        address: relayPublicBaseUrl(conn),
        ...(conn.own === undefined ? {} : { own: conn.own }),
      };
}

/** Registers this business on the website relay (or saves an existing site's keys). */
async function connectRelay(c: Ctx, a: Args, fetchImpl: typeof fetch) {
  const input = checked(relayInput, a, 'relay connection');
  const url = input.url.replace(/\/+$/, '');
  if ('siteId' in input) {
    saveRelayConnection(c, { url, siteId: input.siteId, pullKey: input.pullKey });
    return relayStatus(c);
  }
  const setup = relaySetupRequest(c);
  let res: Response;
  try {
    res = await fetchImpl(`${url}/v1/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.adminToken}` },
      body: JSON.stringify(setup),
    });
  } catch (error) {
    throw new SamError('VALIDATION', `Couldn't reach the relay at ${url}`, { cause: error });
  }
  const body = (await res.json().catch(() => ({}))) as {
    siteId?: unknown;
    pullKey?: unknown;
    error?: { message?: string };
  };
  if (res.status === 401) throw new SamError('VALIDATION', 'The relay did not accept that token');
  if (!res.ok || typeof body.siteId !== 'string' || typeof body.pullKey !== 'string') {
    throw new SamError(
      'VALIDATION',
      `The relay said no: ${body.error?.message ?? `status ${String(res.status)}`}`,
    );
  }
  saveRelayConnection(c, { url, siteId: body.siteId, pullKey: body.pullKey });
  return relayStatus(c);
}

/** API keys, inbound webhooks, lead scoring starters and the website relay. */
export const adminOps: Record<string, Operation> = {
  // ---- Apps that automations send to ----
  apps: { permission: 'configure', reads: true, run: (c) => appConnections(c) },
  saveApp: {
    permission: 'configure',
    run: (c, a) => {
      saveAppConnection(c, str(a, 'app'), a.settings);
      return appConnections(c);
    },
  },
  removeApp: {
    permission: 'configure',
    run: (c, a) => {
      removeAppConnection(c, str(a, 'app'));
      return appConnections(c);
    },
  },
  /** Posts "SAM is connected" to a chat app, to check the link works. */
  testApp: {
    permission: 'configure',
    run: async (c, a, { options }) => {
      const app = checked(z.enum(['slack', 'teams', 'discord']), a.app, 'app');
      try {
        await sendAppMessage(c, app, 'SAM is connected. Automations can post here now.', {
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        });
      } catch (error) {
        throw new SamError(
          'CONFLICT',
          `The test didn't arrive: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { sent: true };
    },
  },

  apiKeys: { permission: 'configure', reads: true, run: (c) => listApiKeys(c) },
  createApiKey: {
    permission: 'configure',
    run: (c, a) => createApiKey(c, as(a)),
  },
  revokeApiKey: { permission: 'configure', run: (c, a) => revokeApiKey(c, str(a, 'id')) },
  /** What the page about keys needs: the parts to pick from and the examples. */
  apiGuide: {
    permission: 'configure',
    reads: true,
    run: () => ({ parts: API_PARTS, perMinute: PER_MINUTE, examples: EXAMPLES }),
  },

  inboundWebhooks: {
    permission: 'configure',
    reads: true,
    run: (c) => {
      const conn = getRelayConnection(c);
      return {
        hooks: listInboundWebhooks(c),
        relayAddress: conn === null ? null : relayPublicBaseUrl(conn),
        relayReplies: hookRepliesOn(c),
      };
    },
  },
  /** Senders from outside then wait for this computer, so only the owner may. */
  setHookReplies: {
    permission: 'manage_team',
    run: (c, a, { options }) => setHookReplies(c, bool(a, 'on'), options.fetch ?? globalThis.fetch),
  },
  createInboundWebhook: {
    permission: 'configure',
    run: (c, a) => createInboundWebhook(c, as(obj(a, 'hook'))),
  },
  setInboundWebhookDisabled: {
    permission: 'configure',
    run: (c, a) => setInboundWebhookDisabled(c, str(a, 'id'), bool(a, 'disabled')),
  },

  // ---- Outgoing webhooks: SAM posts events to another app ----
  outgoingWebhooks: { permission: 'configure', reads: true, run: (c) => listOutgoingWebhooks(c) },
  createOutgoingWebhook: {
    permission: 'configure',
    run: (c, a) => createOutgoingWebhook(c, as(obj(a, 'hook'))),
  },
  updateOutgoingWebhook: {
    permission: 'configure',
    run: (c, a) => updateOutgoingWebhook(c, str(a, 'id'), as(obj(a, 'hook'))),
  },
  setOutgoingWebhookDisabled: {
    permission: 'configure',
    run: (c, a) => setOutgoingWebhookDisabled(c, str(a, 'id'), bool(a, 'disabled')),
  },
  deleteOutgoingWebhook: {
    permission: 'configure',
    run: (c, a) => deleteOutgoingWebhook(c, str(a, 'id')),
  },
  testOutgoingWebhook: {
    permission: 'configure',
    run: (c, a, { options }) =>
      testOutgoingWebhook(
        c,
        str(a, 'id'),
        options.fetch === undefined ? {} : { fetch: options.fetch },
      ),
  },
  webhookDeliveries: {
    permission: 'configure',
    reads: true,
    run: (c, a) => listWebhookDeliveries(c, str(a, 'id')),
  },

  addStarterScoreRules: { permission: 'configure', run: (c) => addStarterScoreRules(c) },

  relay: { permission: 'configure', reads: true, run: (c) => relayStatus(c) },
  connectRelay: {
    permission: 'configure',
    run: (c, a, { options }) => connectRelay(c, a, options.fetch ?? globalThis.fetch),
  },
  /** One's own web address in every link: the whole business's, so the owner's to choose. */
  checkOwnAddress: {
    permission: 'manage_team',
    run: (c, a, { options }) =>
      checkOwnAddress(c, str(a, 'address'), { dns: options.dns, fetch: options.fetch }),
  },
  setOwnAddress: {
    permission: 'manage_team',
    run: (c, a, { options }) =>
      setOwnAddress(c, str(a, 'address'), { dns: options.dns, fetch: options.fetch }),
  },
  clearOwnAddress: {
    permission: 'manage_team',
    run: (c) => {
      clearOwnAddress(c);
      return null;
    },
  },

  // ---- Weekly summary email ----
  digestSettings: { permission: 'configure', reads: true, run: (c) => getDigestSettings(c) },
  saveDigestSettings: {
    permission: 'configure',
    run: (c, a) => saveDigestSettings(c, obj(a, 'settings')),
  },
  sendDigestNow: {
    permission: 'configure',
    run: async (c, _a, { options }) => {
      const email = options.channels?.email;
      if (email === undefined) {
        throw new SamError('CONFLICT', 'Connect your mailbox in Settings > Connections first');
      }
      return sendDigest(c, email, { now: true });
    },
  },

  // ---- Backups of the whole workspace ----
  backups: {
    permission: 'configure',
    reads: true,
    run: (_c, _a, { options }) => ({
      items: listBackups(workspaceOf(options)),
      restorePending: pendingRestore(workspaceOf(options)),
    }),
  },
  backupNow: {
    permission: 'configure',
    run: (c, _a, { options }) => backupNow(c, workspaceOf(options)),
  },
  /** Owner only (manage_team is the owner's alone): it replaces all the business's data. */
  restoreBackup: {
    permission: 'manage_team',
    run: (_c, a, { options }) => stageRestore(workspaceOf(options), str(a, 'name')),
  },
};

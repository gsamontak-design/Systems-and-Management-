import { receiveHelperAnswer } from '../service/jobHelpers.js';
import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type JsonWebKey,
} from 'node:crypto';
import { z } from 'zod';
import type { SamEvent } from '../events/events.js';
import { SamError, isSamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { isPartnerHook, receiveFromPartner } from '../revenue/partners.js';
import { getSettings } from '../settings/settings.js';
import { readSecret, saveSecret, secretMayReturn } from '../security/secretBox.js';
import { workspaceSecret } from '../security/secrets.js';
import { receiveWebhook, recordTrackingHit } from '../inbound/inbound.js';
import { receiveFormEntry } from '../forms/heldEntries.js';
import { receiveVisit } from '../marketing/websiteVisits.js';
import { receiveTopicChoices } from '../channels/topics.js';
import { receiveTwilioSms } from '../channels/smsAccount.js';
import { receiveFromVisitor } from '../channels/chatAnswers.js';
import { recordSurveyAnswer } from '../service/surveys.js';
import { recordArticleFeedback } from '../service/knowledge.js';
import { receiveRelayBooking } from '../service/booking.js';
import { receiveWithdrawal } from '../service/withdrawals.js';
import { answerQuote, recordQuoteOpened } from '../revenue/quotes.js';
import { receiveOwnSurvey } from '../service/ownSurveys.js';
import { stopCardByToken } from '../revenue/cardAgreements.js';
import { confirmOptIn } from '../forms/optIn.js';
import { recordPageView } from '../forms/pages.js';
import { receivePortalMessage } from '../service/portal.js';
import { receiveFileOpen } from '../crm/fileLinks.js';
import { receiveAiAsk } from '../aidoor/requests.js';
import { receiveSignature } from '../service/signing.js';

/**
 * The relay is a small free service on the internet (Cloudflare Workers) that receives email
 * opens and clicks, unsubscribes, form entries and webhooks while the client's computer may
 * be off. This app collects them from the relay and saves them here; the relay then deletes
 * them. Form entries and webhooks are sealed to this app's key, so the relay can't read them.
 */
const PRIVATE_KEY = 'relay_private_key';
const CONNECTION_KEY = 'relay_connection';
/** Must match the relay (packages/relay/src/crypto.ts). */
const SEAL_INFO = 'sam-relay-seal-v1';

function privateKeyJwk(ctx: Ctx): JsonWebKey {
  const saved = readSecret(ctx, PRIVATE_KEY);
  if (saved !== null) return JSON.parse(saved) as JsonWebKey;
  // A new key would make everything already sealed to the old one unreadable for good.
  if (secretMayReturn(ctx, PRIVATE_KEY)) {
    throw new SamError(
      'CONFLICT',
      "SAM can't open the relay's key in your Mac's Keychain. Unlock the Keychain and open SAM again.",
    );
  }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  saveSecret(ctx, PRIVATE_KEY, JSON.stringify(jwk));
  return jwk;
}

/** What the relay needs to set this business up. Nothing in it is secret except the tracking key. */
export function relaySetupRequest(ctx: Ctx): {
  businessName: string;
  trackingKey: string;
  publicKey: { x: string; y: string };
} {
  const settings = getSettings(ctx);
  if (settings === null) {
    throw new SamError('VALIDATION', 'Add your business details before connecting the relay');
  }
  const jwk = privateKeyJwk(ctx);
  return {
    businessName: settings.businessName,
    trackingKey: workspaceSecret(ctx, 'tracking_secret'),
    publicKey: { x: jwk.x ?? '', y: jwk.y ?? '' },
  };
}

const sealedSchema = z
  .object({
    v: z.literal(1),
    epk: z.object({ x: z.string(), y: z.string() }).strict(),
    iv: z.string(),
    ct: z.string(),
  })
  .strict();

/** Opens something the relay sealed to this app. Throws if it was altered. */
export function openSealed(ctx: Ctx, sealed: unknown): string {
  const box = sealedSchema.safeParse(sealed);
  if (!box.success) throw new SamError('VALIDATION', 'Not a sealed relay item');
  const privateKey = createPrivateKey({ key: privateKeyJwk(ctx), format: 'jwk' });
  try {
    const publicKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: box.data.epk.x, y: box.data.epk.y },
      format: 'jwk',
    });
    const shared = diffieHellman({ privateKey, publicKey });
    const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), SEAL_INFO, 32));
    const data = Buffer.from(box.data.ct, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.data.iv, 'base64url'));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([
      decipher.update(data.subarray(0, data.length - 16)),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    throw new SamError('VALIDATION', 'A relay item could not be opened', { cause: error });
  }
}

const connectionSchema = z
  .object({
    url: z.url({ protocol: /^https?$/ }),
    siteId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    pullKey: z.string().min(20).max(200),
  })
  .strict();
export type RelayConnection = z.infer<typeof connectionSchema> & {
  /** The business's own web address in front of the relay (ownAddress.ts), for links. */
  own?: string;
};
export const OWN_ADDRESS_KEY = 'relay_own_address';

export function saveRelayConnection(
  ctx: Ctx,
  input: z.infer<typeof connectionSchema>,
): RelayConnection {
  const v = parseInput(connectionSchema, input, 'relay connection');
  const clean = { ...v, url: v.url.replace(/\/+$/, '') };
  saveSecret(ctx, CONNECTION_KEY, JSON.stringify(clean));
  return clean;
}

export function getRelayConnection(ctx: Ctx): RelayConnection | null {
  const saved = readSecret(ctx, CONNECTION_KEY);
  if (saved === null) return null;
  const conn = connectionSchema.parse(JSON.parse(saved));
  const own = JSON.parse(
    (ctx.db
      .prepare('SELECT value FROM workspace_meta WHERE key = ?')
      .pluck()
      .get(OWN_ADDRESS_KEY) as string | undefined) ?? 'null',
  ) as { url: string; relay: string; siteId: string } | null;
  return own?.relay === conn.url && own.siteId === conn.siteId ? { ...conn, own: own.url } : conn;
}

/** The public address for every link SAM makes: the business's own when it has one. */
export function relayPublicBaseUrl(connection: RelayConnection): string {
  return `${connection.own ?? connection.url}/s/${connection.siteId}`;
}

/** What to say when the relay online was set up before it could do something. */
export const oldRelay = (what: string): SamError =>
  new SamError(
    'CONFLICT',
    `Your online relay is an older version that can't show ${what} yet. Update the relay, then try again.`,
  );

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SamError('VALIDATION', 'A relay item is not valid JSON', { cause: error });
  }
}

export interface RelayItem {
  id: number;
  at: string;
  kind:
    | 'open'
    | 'click'
    | 'unsubscribe'
    | 'form'
    | 'hook'
    | 'sms'
    | 'chat'
    | 'survey'
    | 'kb'
    | 'booking'
    | 'quote'
    | 'quote_open'
    | 'view'
    | 'portal'
    | 'confirm'
    | 'document'
    | 'visit'
    | 'sign'
    | 'card'
    | 'ask'
    | 'topics'
    | 'withdraw'
    | 'helper'
    | 'ai';
  data: string;
  /** What the program that opened or clicked calls itself; sent for robots only. */
  agent?: string;
}

/** When an item came in, and the key it is saved once under. */
function itemTime(ctx: Ctx, siteId: string, item: RelayItem): { at: Date; key: string } {
  // The relay's clock may be ahead of this computer's; never record things in the future.
  const reported = new Date(item.at);
  const now = ctx.now();
  const at = Number.isNaN(reported.getTime()) || reported > now ? now : reported;
  return { at, key: `relay:${siteId}:${String(item.id)}` };
}

/**
 * A webhook that came through the relay, as the event it is (the same one when repeated); null
 * when it is another SAM talking to this one.
 */
export function receiveRelayHook(ctx: Ctx, siteId: string, item: RelayItem): SamEvent | null {
  const { at, key } = itemTime(ctx, siteId, item);
  const hook = parseJson(openSealed(ctx, parseJson(item.data))) as {
    hookId: string;
    body: string;
    signature: string | null;
    delivery: string | null;
  };
  if (isPartnerHook(ctx, hook.hookId)) {
    receiveFromPartner(ctx, hook.hookId, hook.body);
    return null;
  }
  return receiveWebhook(ctx, {
    hookId: hook.hookId,
    body: hook.body,
    signature: hook.signature ?? undefined,
    delivery: hook.delivery ?? undefined,
    at,
    fallbackKey: key,
  });
}

/** Saves one item from the relay. Safe to repeat: each item is saved once. */
export function applyRelayItem(ctx: Ctx, siteId: string, item: RelayItem): void {
  const { at, key } = itemTime(ctx, siteId, item);
  switch (item.kind) {
    case 'open':
    case 'click':
    case 'unsubscribe':
      if (recordTrackingHit(ctx, item.data, at, item.agent) === null) {
        throw new SamError('VALIDATION', 'The tracking code is not genuine');
      }
      return;
    case 'form': {
      const { formId, fields, files } = parseJson(openSealed(ctx, parseJson(item.data))) as {
        formId: string;
        fields: Record<string, string>;
        files?: unknown;
      };
      receiveFormEntry(ctx, { formId, fields, at, key, files });
      return;
    }
    case 'hook':
      receiveRelayHook(ctx, siteId, item);
      return;
    case 'sms': {
      const sms = parseJson(openSealed(ctx, parseJson(item.data))) as {
        url: string;
        body: string;
        signature: string | null;
      };
      receiveTwilioSms(ctx, { url: sms.url, body: sms.body, signature: sms.signature, at });
      return;
    }
    case 'chat': {
      receiveFromVisitor(ctx, parseJson(openSealed(ctx, parseJson(item.data))), { key, at });
      return;
    }
    case 'survey': {
      const answer = parseJson(openSealed(ctx, parseJson(item.data))) as {
        token: string;
        score: number;
        comment: string | null;
      };
      recordSurveyAnswer(ctx, answer.token, { score: answer.score, comment: answer.comment, at });
      return;
    }
    case 'ask':
      receiveOwnSurvey(ctx, parseJson(openSealed(ctx, parseJson(item.data))), { key, at });
      return;
    case 'kb': {
      const vote = parseJson(item.data) as { slug?: unknown; helpful?: unknown };
      if (typeof vote.slug !== 'string' || typeof vote.helpful !== 'boolean') {
        throw new SamError('VALIDATION', 'Not a help centre vote');
      }
      recordArticleFeedback(ctx, vote.slug, { helpful: vote.helpful });
      return;
    }
    case 'booking': {
      // Cancelling or moving carries only the signed link (and a time); a booking is sealed.
      const raw = parseJson(item.data) as Record<string, unknown> | null;
      const linked = typeof raw?.cancel === 'string' || typeof raw?.move === 'string';
      const data = linked ? raw : parseJson(openSealed(ctx, raw));
      receiveRelayBooking(ctx, data, key);
      return;
    }
    case 'helper':
      receiveHelperAnswer(ctx, parseJson(openSealed(ctx, parseJson(item.data))), at);
      return;
    case 'withdraw':
      receiveWithdrawal(ctx, parseJson(openSealed(ctx, parseJson(item.data))), at);
      return;
    case 'quote': {
      const answer = parseJson(openSealed(ctx, parseJson(item.data))) as {
        token?: unknown;
        decision?: unknown;
        name?: unknown;
        note?: unknown;
        picks?: unknown;
        totalCents?: unknown;
      };
      if (
        typeof answer.token !== 'string' ||
        (answer.decision !== 'accepted' && answer.decision !== 'declined') ||
        typeof answer.name !== 'string'
      ) {
        throw new SamError('VALIDATION', 'Not a quote answer');
      }
      answerQuote(ctx, answer.token, {
        decision: answer.decision,
        name: answer.name,
        note: typeof answer.note === 'string' ? answer.note : null,
        // Checked and added up again by decideQuote.
        ...(Array.isArray(answer.picks) ? { picks: answer.picks.map(String) } : {}),
        ...(typeof answer.totalCents === 'number' ? { totalCents: answer.totalCents } : {}),
        at,
      });
      return;
    }
    case 'sign':
      receiveSignature(ctx, parseJson(openSealed(ctx, parseJson(item.data))), at);
      return;
    case 'ai':
      receiveAiAsk(ctx, parseJson(openSealed(ctx, parseJson(item.data))), { key, at });
      return;
    case 'topics':
      receiveTopicChoices(ctx, parseJson(item.data));
      return;
    case 'card':
      // The signed link itself, applied as if pressed here.
      stopCardByToken(ctx, item.data);
      return;
    case 'quote_open':
      recordQuoteOpened(ctx, item.data, at);
      return;
    case 'view':
      recordPageView(ctx, parseJson(item.data) as { slug: unknown }, at);
      return;
    case 'portal':
      receivePortalMessage(ctx, parseJson(openSealed(ctx, parseJson(item.data))), { key, at });
      return;
    case 'confirm':
      // A double opt-in click: the signed link itself, applied as if clicked here.
      if (!confirmOptIn(ctx, item.data, at)) {
        throw new SamError('VALIDATION', 'The confirm link is not genuine or has expired');
      }
      return;
    case 'document':
      receiveFileOpen(ctx, parseJson(item.data), { key, at });
      return;
    case 'visit':
      receiveVisit(ctx, parseJson(openSealed(ctx, parseJson(item.data))), { key, at });
      return;
  }
}

const REJECTABLE = new Set(['VALIDATION', 'NOT_FOUND', 'UNAUTHORIZED', 'CONFLICT']);

export interface PullResult {
  saved: number;
  /** Items that could not be used (forged, for a deleted webhook...); they are dropped. */
  rejected: { id: number; kind: string; reason: string }[];
}

/**
 * Collects everything waiting on the relay, saves it here, then tells the relay to forget
 * it. If anything goes wrong halfway, the next pull picks up where it stopped without
 * saving anything twice.
 */
export async function pullRelay(ctx: Ctx, fetchImpl: typeof fetch = fetch): Promise<PullResult> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const base = `${conn.url}/v1/sites/${conn.siteId}`;
  const headers = { Authorization: `Bearer ${conn.pullKey}` };
  const result: PullResult = { saved: 0, rejected: [] };
  for (let round = 0; round < 100; round++) {
    const res = await fetchImpl(`${base}/inbox?limit=200`, { headers });
    if (!res.ok) throw new SamError('CONFLICT', `The relay answered ${String(res.status)}`);
    const page = (await res.json()) as { items: RelayItem[]; more: boolean };
    if (page.items.length === 0) break;
    for (const item of page.items) {
      try {
        applyRelayItem(ctx, conn.siteId, item);
        result.saved++;
      } catch (error) {
        // Bad items are dropped; anything unexpected stops before telling the relay to forget.
        if (!isSamError(error) || !REJECTABLE.has(error.code)) throw error;
        result.rejected.push({ id: item.id, kind: item.kind, reason: error.message });
      }
    }
    const last = page.items[page.items.length - 1]?.id ?? 0;
    const ack = await fetchImpl(`${base}/ack`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upTo: last }),
    });
    if (!ack.ok) throw new SamError('CONFLICT', `The relay answered ${String(ack.status)}`);
    if (!page.more) break;
  }
  return result;
}

import { getContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { signTrackingToken } from '../security/tracking.js';
import { getSettings } from '../settings/settings.js';
import { contactTopics } from './topics.js';

/** The longest code a link may carry; both ends refuse longer ones (security/tracking.ts). */
const MAX_TOKEN = 4096;

export interface PreferenceLink {
  /** Null while SAM has no web address. */
  url: string | null;
  /** False when the page can only offer to stop every marketing email. */
  topics: boolean;
}

/**
 * One person's own email preferences page, to copy into a chat or letter. The page is on the
 * relay, which knows nothing about anyone, so the signed link itself carries the topics and
 * which are on. Whoever has the link can change that person's choices, as with the link in
 * every email, but sees no name or address.
 */
export function preferenceLink(ctx: Ctx, contactId: string): PreferenceLink {
  const c = getContact(ctx, contactId);
  if (c.email === null) throw new SamError('CONFLICT', 'This person has no email address');
  const conn = getRelayConnection(ctx);
  const base = conn === null ? getSettings(ctx)?.publicBaseUrl : relayPublicBaseUrl(conn);
  if (base === undefined) return { url: null, topics: false };
  const link = (topics: { key: string; name: string; on: boolean }[]) =>
    signTrackingToken(ctx, {
      kind: 'unsubscribe',
      contactId,
      messageId: 'preferences',
      ...(topics.length === 0 ? {} : { topics }),
    });
  let topics = contactTopics(ctx, contactId).map((t) => ({
    key: t.key,
    name: t.name,
    on: t.wanted,
  }));
  if (conn !== null && !relayCan(ctx, 'topics')) topics = [];
  const any = topics.length > 0;
  // This computer's own page looks the topics up, so its links stay short.
  if (conn === null) topics = [];
  // shortcut: a business with dozens of topics gets the first ones that fit in a link.
  while (link(topics).length > MAX_TOKEN) topics.pop();
  return { url: `${base.replace(/\/+$/, '')}/u/${link(topics)}`, topics: any };
}

import { listConnectedApps } from '../ai/connectedApps.js';
import { otherEngineStatus } from '../ai/otherEngine.js';
import { slackChatStatus } from '../ai/slackChat.js';
import { hasHouseKey } from '../companies/registers.js';
import { hasMapKey } from '../service/visitDrives.js';
import { hasMailbox } from '../channels/mailboxes.js';
import { getSmsAccount } from '../channels/smsAccount.js';
import type { Ctx } from '../crm/context.js';
import { readSecret } from '../security/secretBox.js';
import { CALENDAR_KEY, listOwnAccounts } from './ownAccounts.js';
import { NAMED } from './named.js';
import { ZOOM_KEY } from './videoLinks.js';
import { listLogTargets } from '../events/logSending.js';
import { listOutgoingWebhooks } from '../events/outgoingWebhooks.js';
import { getRelayConnection } from '../relay/relay.js';
import { stripeStatus } from '../revenue/stripe.js';
import { listDoors } from '../security/outsideAccess.js';
import { listInboundWebhooks } from '../security/inboundWebhooks.js';
import { getCalendarFeeds } from '../service/booking.js';
import { listShops } from '../shops/shops.js';
import { appConnections, type AppName } from '../workflows/apps.js';
import { discordInbox } from '../workflows/discordInbox.js';
import { listLiveLinks } from '../workflows/liveLinks.js';

/**
 * Everything SAM can connect to, in one list: what it does, what it takes and where it is set
 * up. A new connection gets a line here.
 */
export interface Connectable {
  id: string;
  name: string;
  area: ConnectArea;
  /** What it does for the business. */
  text: string;
  /** What you must have for it. */
  needs: string;
  /** The screen where it is set up. */
  path: string;
  /** Whether it is on; null for what is used once, like bringing in a file. */
  on: boolean | null;
  /**
   * How we know it works: SAM's own tests against a stand-in, the maker's documentation, or a
   * standard every such app follows (email, calendar links).
   */
  proof: 'tests' | 'maker' | 'standard';
  /** What to do, where its own screen doesn't say it. */
  steps?: string[];
  /** The maker's own page about it. */
  help?: string;
}
export const CONNECT_AREAS = [
  'Email, texts and chat',
  'Social networks and advertising',
  'Selling and money',
  'Moving in',
  'Team apps',
  'AI apps',
  'Your website and other programs',
] as const;
export type ConnectArea = (typeof CONNECT_AREAS)[number];

export type Line = Omit<Connectable, 'on' | 'proof'> & {
  proof?: Connectable['proof'];
  on: (ctx: Ctx) => boolean | null;
};

const once = () => null;
const some = (ctx: Ctx, table: string, where = '1') =>
  ctx.db.prepare(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`).get() !== undefined;
const shop = (kind: string) => (ctx: Ctx) =>
  listShops(ctx).some((s) => s.kind === kind && s.connected);
const app = (name: AppName) => (ctx: Ctx) =>
  appConnections(ctx).some((a) => a.app === name && a.connected);
const inSteps = (id: AppName, name: string, text: string, needs: string): Line => ({
  id,
  name,
  area: 'Team apps',
  text,
  needs,
  path: 'settings',
  on: app(id),
});

const LINES: readonly Line[] = [
  {
    id: 'mailbox',
    name: 'Email (Gmail, Outlook or any mailbox)',
    area: 'Email, texts and chat',
    text: 'Sends from your own address, and puts replies with the right person.',
    needs: 'Your email address and an app password, or a sign-in with Google or Microsoft.',
    path: 'settings',
    on: hasMailbox,
  },
  {
    id: 'texts',
    name: 'Texts and WhatsApp (Twilio)',
    area: 'Email, texts and chat',
    text: 'Sends and answers text messages. WhatsApp works through the same account, and so can calls (set up under Calls).',
    needs: 'Your own Twilio account and a number there. Twilio charges for each message.',
    path: 'settings',
    on: (ctx) => getSmsAccount(ctx) !== null,
  },
  {
    id: 'calendars',
    name: 'Calendars',
    area: 'Email, texts and chat',
    text: 'Keeps booking times free of what is already in your own calendar.',
    needs: 'The secret address of your calendar, from Google, Apple or Outlook.',
    path: 'bookings',
    on: (ctx) => getCalendarFeeds(ctx).length > 0,
  },
  {
    id: 'calendar-both-ways',
    name: 'Calendar, both ways (Google, Microsoft, iCloud)',
    area: 'Email, texts and chat',
    text: 'Puts your bookings and events in your own calendar, and makes Google Meet or Teams links.',
    needs: 'An iCloud app password, or a sign-in with Google or Microsoft.',
    path: 'bookings',
    on: (ctx) => readSecret(ctx, CALENDAR_KEY) !== null,
  },
  {
    id: 'zoom',
    name: 'Zoom',
    area: 'Email, texts and chat',
    text: 'Makes a new meeting for each booking, and marks who came to an online event.',
    needs: 'An app you make for your own Zoom account, and its keys.',
    path: 'bookings',
    on: (ctx) => readSecret(ctx, ZOOM_KEY) !== null,
  },
  {
    id: 'own-accounts',
    name: 'Google and Microsoft accounts',
    area: 'Team apps',
    text: 'For email, your calendar, files in Google Drive and OneDrive, and signing in to SAM.',
    needs: 'An app you make for your own business at Google or Microsoft.',
    path: 'google-microsoft',
    on: (ctx) => listOwnAccounts(ctx).length > 0,
  },
  {
    id: 'bluesky',
    name: 'Bluesky',
    area: 'Social networks and advertising',
    text: 'Puts your planned posts up at their time, and reads likes and comments back.',
    needs: 'Your Bluesky account and an app password you make there.',
    path: 'social',
    on: (ctx) => some(ctx, 'social_accounts', "network = 'bluesky'"),
  },
  {
    id: 'mastodon',
    name: 'Mastodon',
    area: 'Social networks and advertising',
    text: 'Puts your planned posts up at their time, and reads likes and comments back.',
    needs: 'Your Mastodon account and an access token you make there.',
    path: 'social',
    on: (ctx) => some(ctx, 'social_accounts', "network = 'mastodon'"),
  },
  {
    id: 'facebook-page',
    name: 'Facebook Page and Instagram',
    area: 'Social networks and advertising',
    text: 'Puts posts up, brings messages and comments into your inbox, and collects advertisement forms.',
    needs: 'Your own app at Meta and the key of your own Page.',
    path: 'social',
    on: (ctx) => some(ctx, 'social_accounts', "network = 'facebook'"),
  },
  {
    id: 'google-leads',
    name: 'Google lead forms',
    area: 'Social networks and advertising',
    text: 'People who fill in the form in your Google advertisement become contacts.',
    needs: 'Your Google Ads account and your website relay.',
    path: 'social',
    on: (ctx) => some(ctx, 'lead_forms', "source = 'google'"),
  },
  {
    id: 'telegram',
    name: 'Telegram',
    area: 'Email, texts and chat',
    text: 'What people write to your own Telegram bot lands in your inbox, and you answer there.',
    needs: 'A free bot you make in Telegram. Customers always write first.',
    path: 'social',
    on: (ctx) => some(ctx, 'social_accounts', "network = 'telegram'"),
  },
  {
    id: 'stripe',
    name: 'Card payments (Stripe)',
    area: 'Selling and money',
    text: 'Puts a pay-by-card link on invoices and writes down what was paid.',
    needs: 'Your own Stripe account and a key from it.',
    path: 'settings',
    on: (ctx) => stripeStatus(ctx).connected,
  },
  {
    id: 'shopify',
    name: 'Shopify',
    area: 'Selling and money',
    text: 'Brings in orders, refunds, customers and products, and baskets people left.',
    needs: 'An app you make for your own shop in Shopify, and its keys.',
    path: 'shops',
    on: shop('shopify'),
  },
  {
    id: 'woocommerce',
    name: 'WooCommerce',
    area: 'Selling and money',
    text: 'Brings in orders, refunds, customers and products.',
    needs: 'A read-only key you make in your shop’s own settings.',
    path: 'shops',
    on: shop('woocommerce'),
  },
  {
    id: 'etsy',
    name: 'Etsy',
    area: 'Selling and money',
    text: 'Brings in the orders from the file Etsy lets you download.',
    needs: 'The orders file from your Etsy shop. SAM can’t fetch it by itself.',
    path: 'shops',
    on: (ctx) => (some(ctx, 'shops', "kind = 'etsy'") ? true : null),
  },
  ...(['HubSpot', 'Mailchimp', 'Salesforce'] as const).map((name): Line => ({
    id: name.toLowerCase(),
    name,
    area: 'Moving in',
    text: 'Moves your people and their history to SAM. You look first, and can undo it.',
    needs: `The files ${name} lets you export.`,
    path: 'move-in',
    on: (ctx) =>
      some(ctx, 'moves', `source = '${name.toLowerCase()}' AND undone_at IS NULL`) ? true : null,
  })),
  {
    id: 'spreadsheet',
    name: 'Any spreadsheet',
    area: 'Moving in',
    text: 'Brings in people from a list in Excel, Google Sheets or another program.',
    needs: 'The list, saved as a CSV file.',
    path: 'import',
    on: once,
  },
  inSteps(
    'slack',
    'Slack',
    'Automations write in a channel, for example when a deal is won.',
    'A webhook link you make in Slack.',
  ),
  {
    id: 'slack-chat',
    name: 'Ask SAM in Slack',
    area: 'Team apps',
    text: 'You and your team ask SAM something from Slack.',
    needs: 'A Slack app you make for your own workspace, and its keys.',
    path: 'ai-reach',
    on: (ctx) => slackChatStatus(ctx).on,
  },
  inSteps(
    'teams',
    'Microsoft Teams',
    'Automations write in a channel. You can’t ask SAM something from Teams: Microsoft lets an app look for new messages only once a day, unless it has a public web address.',
    'A workflow link you make in Teams.',
  ),
  inSteps(
    'discord',
    'Discord',
    'Automations write in a channel.',
    'A webhook link you make in Discord.',
  ),
  {
    id: 'discord-inbox',
    name: 'Messages from Discord',
    area: 'Team apps',
    text: 'New messages in a Discord channel start automations.',
    needs: 'A Discord bot you make for your own server, and its key.',
    path: 'settings',
    on: (ctx) => discordInbox(ctx).connected,
  },
  inSteps(
    'sheets',
    'Google Sheets',
    'Automations add a row to a sheet.',
    'A small script you paste into your sheet. SAM shows it to you.',
  ),
  inSteps(
    'notion',
    'Notion',
    'Automations add a page to a Notion database.',
    'A key from Notion and the address of your database.',
  ),
  inSteps(
    'airtable',
    'Airtable',
    'Automations add a row to an Airtable table.',
    'A key from Airtable and the name of your table.',
  ),
  {
    id: 'ai-assistants',
    name: 'Claude, Codex and other AI apps',
    area: 'AI apps',
    text: 'An AI app on this computer works with SAM, as far as you allow.',
    needs: 'The AI app. SAM makes the setup for you to paste in.',
    path: 'signin',
    on: (ctx) => some(ctx, 'ai_connections', 'revoked_at IS NULL'),
  },
  {
    id: 'mcp-apps',
    name: 'Tools for SAM’s own AI',
    area: 'AI apps',
    text: 'Gives SAM’s AI tools from another app that speaks MCP.',
    needs: 'The address of that app, and its key if it has one.',
    path: 'ai-apps',
    on: (ctx) => listConnectedApps(ctx).length > 0,
  },
  {
    id: 'other-engine',
    name: 'Another AI model',
    area: 'AI apps',
    text: 'Lets SAM think with a model you run or pay for, instead of the one inside.',
    needs: 'The address and name of the model, and a key if it needs one.',
    path: 'ai-reach',
    on: (ctx) => otherEngineStatus(ctx).on,
  },
  {
    id: 'relay',
    name: 'Your website',
    area: 'Your website and other programs',
    text: 'Forms, chat, bookings and visits on your website reach SAM, also while this computer sleeps.',
    needs: 'The small online part of SAM, on a Cloudflare account of your own.',
    path: 'settings',
    on: (ctx) => getRelayConnection(ctx) !== null,
  },
  {
    id: 'browser-add-on',
    name: 'Browser add-on',
    area: 'Your website and other programs',
    text: 'Saves a person from an email or a website to SAM with one click.',
    needs: 'Chrome, Edge or Brave on this computer.',
    path: 'browser-add-on',
    on: (ctx) => some(ctx, 'addon_keys'),
  },
  {
    id: 'outside',
    name: 'Phones and other computers',
    area: 'Your website and other programs',
    text: 'You and your team open this SAM from another computer or a phone.',
    needs: 'Only the owner can open a way in, and can close it at any time.',
    path: 'outside',
    on: (ctx) => listDoors(ctx).some((d) => d.open),
  },
  {
    id: 'webhooks',
    name: 'Any other program (webhooks)',
    area: 'Your website and other programs',
    text: 'Passes news between SAM and any program that can send or take a webhook.',
    needs: 'An account with that program. News that comes in needs your website connection.',
    path: 'hooks',
    on: (ctx) =>
      listOutgoingWebhooks(ctx).some((h) => h.disabledAt === null) ||
      listInboundWebhooks(ctx).some((h) => h.disabledAt === null),
  },
  {
    id: 'companies-house',
    name: 'Companies House (UK)',
    area: 'Your website and other programs',
    text: 'Looks up and finds UK companies in the open register.',
    needs: 'A free account with Companies House, and the key it gives you.',
    path: 'new-business',
    on: hasHouseKey,
  },
  {
    id: 'geoapify',
    name: 'Geoapify',
    area: 'Your website and other programs',
    text: 'Works out real driving times between visits. Only where they are goes out.',
    needs: 'A free account with Geoapify, and the key it gives you.',
    path: 'visits',
    on: hasMapKey,
  },
  {
    id: 'live-links',
    name: 'Live links',
    area: 'Your website and other programs',
    text: 'Stays connected to another program and starts automations with what it sends.',
    needs: 'The address the other program gives you.',
    path: 'settings',
    on: (ctx) => listLiveLinks(ctx).length > 0,
  },
  {
    id: 'api',
    name: 'Your own programs',
    area: 'Your website and other programs',
    text: 'Programs on this computer read and change SAM, as far as their key allows.',
    needs: 'Someone who can program.',
    path: 'keys',
    on: (ctx) => some(ctx, 'api_keys', 'revoked_at IS NULL'),
  },
  {
    id: 'logs',
    name: 'Log programs',
    area: 'Your website and other programs',
    text: 'Sends SAM’s activity log to a program that watches over logs.',
    needs: 'The address of that program.',
    path: 'logs',
    on: (ctx) => listLogTargets(ctx).length > 0,
  },
];

export const listConnectables = (ctx: Ctx): Connectable[] =>
  [...LINES, ...NAMED].map((l) => ({ ...l, proof: l.proof ?? 'tests', on: l.on(ctx) }));

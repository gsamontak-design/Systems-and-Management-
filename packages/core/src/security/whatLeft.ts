import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { getRelayConnection } from '../relay/relay.js';
import { countOpen, onWayOut, type WayOut } from './wayOut.js';

/** What left this computer, in plain words and by day. Kept for a year. */
const KEEP_DAYS = 365;
const FLUSH_MS = 5000;

/** Who is behind an address, and what for. The first that fits is taken. */
const KNOWN: [RegExp, string, string][] = [
  [/(^|\.)huggingface\.co$|(^|\.)hf\.co$/, 'Hugging Face', 'Getting the AI model'],
  [/(^|\.)stripe\.com$/, 'Stripe', 'Card payments'],
  [/(^|\.)twilio\.com$/, 'Twilio', 'Texts, WhatsApp and calls'],
  [/(^|\.)openstreetmap\.org$|^overpass-api\.de$/, 'OpenStreetMap', 'Finding an address or businesses on the map'],
  [/(^|\.)geoapify\.com$/, 'Geoapify', 'Driving times between visits'],
  [/(^|\.)frankfurter\.dev$/, 'Frankfurter', 'Exchange rates'],
  [/company-information\.service\.gov\.uk$/, 'Companies House', 'Looking up a company'],
  [/^recherche-entreprises\.api\.gouv\.fr$/, 'The French register', 'Looking for companies in France'],
  [/(^|\.)gleif\.org$/, 'GLEIF', 'Looking up a company'],
  [/(^|\.)search\.brave\.com$/, 'Brave Search', 'Web lookup for the AI'],
  [/(^|\.)slack\.com$/, 'Slack', 'Messages in Slack'],
  [/(^|\.)zoom\.us$/, 'Zoom', 'Online meetings'],
  [/(^|\.)(facebook|instagram)\.com$/, 'Meta', 'Facebook, Instagram and WhatsApp'],
  [/(^|\.)discord\.com$/, 'Discord', 'Messages in Discord'],
  [/(^|\.)telegram\.org$/, 'Telegram', 'Messages in Telegram'],
  [/(^|\.)bsky\.(social|app|network)$/, 'Bluesky', 'Social posts'],
  [/(^|\.)notion\.com$/, 'Notion', 'An automation'],
  [/(^|\.)airtable\.com$/, 'Airtable', 'An automation'],
  [/(^|\.)postmarkapp\.com$/, 'Postmark', 'Sending email'],
  [/(^|\.)amazonaws\.com$/, 'Amazon', 'Sending email or keeping copies'],
  [/(^|\.)myshopify\.com$/, 'Shopify', 'Your online shop'],
  [/(^|\.)(push\.apple|googleapis|google)\.com$/, 'Google or Apple', 'The account you connected, or news on a phone'],
  [/(^|\.)(microsoftonline|microsoft|office|office365|outlook)\.com$/, 'Microsoft', 'The account you connected'],
  [/(^|\.)(github|githubusercontent)\.com$/, 'GitHub', 'Looking for a new version of SAM'],
]; // prettier-ignore
/** Each of these is on the page of outside services (web/public/legal/services.html). */
export const KNOWN_RECEIVERS = [...new Set(KNOWN.map(([, who]) => who))];
const MAIL_PORTS = new Set([25, 143, 465, 587, 993, 2525]);

function receiver(ctx: Ctx, host: string, port: number): { who: string; reason: string } {
  const relay = getRelayConnection(ctx);
  if (relay !== null && new URL(relay.url).hostname === host) {
    return { who: 'Your online relay', reason: 'Bookings, forms, chat and pages on your website' };
  }
  if (MAIL_PORTS.has(port))
    return { who: 'Your mail company', reason: 'Sending and getting email' };
  const known = KNOWN.find(([at]) => at.test(host));
  if (known !== undefined) return { who: known[1], reason: known[2] };
  return { who: host, reason: 'An address you, an automation or a connection uses' };
}

/** Writes down everything that leaves from now on. Returns how to stop. */
export function recordWhatLeaves(ctx: Ctx): () => void {
  const waiting = new Map<string, WayOut & { hour: string; times: number }>();
  const flush = () => {
    if (waiting.size === 0) return;
    const add = ctx.db.prepare(
      `INSERT INTO outside_calls (hour, host, port, reason, ai, times, sent, received)
       VALUES (@hour, @host, @port, @reason, @ai, @times, @sent, @received)
       ON CONFLICT DO UPDATE SET times = times + excluded.times, sent = sent + excluded.sent,
         received = received + excluded.received`,
    );
    const all = [...waiting.values()];
    ctx.db.transaction(() => {
      for (const { opened: _, ...w } of all) {
        add.run({ ...w, reason: w.reason ?? '', ai: Number(w.ai) });
      }
      ctx.db
        .prepare('DELETE FROM outside_calls WHERE hour < ?')
        .run(new Date(ctx.now().getTime() - KEEP_DAYS * 86_400_000).toISOString());
    })();
    // Only once it is saved: a busy database is tried again at the next turn.
    waiting.clear();
  };
  const stop = onWayOut((way) => {
    const hour = `${ctx.now().toISOString().slice(0, 13)}:00:00.000Z`;
    const key = [hour, way.host, way.port, way.reason, way.ai].join('|');
    const w = waiting.get(key) ?? { ...way, hour, times: 0, sent: 0, received: 0 };
    w.times += Number(way.opened);
    w.sent += way.sent;
    w.received += way.received;
    waiting.set(key, w);
  });
  const save = () => {
    countOpen();
    try {
      flush();
    } catch {
      // Tried again at the next turn.
    }
  };
  flushers.set(ctx.db, save);
  const timer = setInterval(save, FLUSH_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    stop();
    save();
    flushers.delete(ctx.db);
  };
}
const flushers = new WeakMap<Ctx['db'], () => void>();

export interface LeftLine {
  hour: string;
  host: string;
  who: string;
  reason: string;
  ai: boolean;
  times: number;
  sent: number;
  received: number;
}
export interface WhatLeft {
  day: string;
  /** SAM is writing it down (only in the running app). */
  watching: boolean;
  lines: LeftLine[];
  /** Times something went out for, or came in from, an AI outside this computer. */
  aiTimes: number;
  /** Requests answered to AI apps that were let into SAM. */
  aiApps: { name: string; times: number }[];
  /** Days with something to show, newest first. */
  days: string[];
}

const daySchema = z.iso.date();

/** One day (in UTC) of what left this computer. */
export function whatLeft(ctx: Ctx, day?: string): WhatLeft {
  flushers.get(ctx.db)?.();
  const on = parseInput(daySchema, day ?? ctx.now().toISOString().slice(0, 10), 'day');
  const rows = ctx.db
    .prepare(
      `SELECT hour, host, port, reason, ai, times, sent, received FROM outside_calls
       WHERE hour >= ? AND hour < ? ORDER BY hour DESC, sent DESC`,
    )
    .all(`${on}T00`, `${on}T24`) as (Omit<LeftLine, 'who' | 'ai'> & { port: number; ai: number })[];
  const lines = rows.map(({ port, ...r }) => {
    const about = receiver(ctx, r.host, port);
    return { ...r, who: about.who, reason: r.reason || about.reason, ai: r.ai === 1 };
  });
  return {
    day: on,
    watching: flushers.has(ctx.db),
    lines,
    aiTimes: lines.reduce((n, l) => n + (l.ai ? l.times : 0), 0),
    aiApps: ctx.db
      .prepare(
        `SELECT coalesce(actor_name, 'An AI app') AS name, COUNT(*) AS times FROM audit_log
         WHERE actor_kind = 'mcp' AND at >= ? AND at < ? GROUP BY 1 ORDER BY 2 DESC`,
      )
      .all(`${on}T00`, `${on}T24`) as WhatLeft['aiApps'],
    days: ctx.db
      .prepare('SELECT DISTINCT substr(hour, 1, 10) FROM outside_calls ORDER BY 1 DESC LIMIT 60')
      .pluck()
      .all() as string[],
  };
}

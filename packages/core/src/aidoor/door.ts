import { createHash } from 'node:crypto';
import { z } from 'zod';
import { aiStopped } from '../ai/aiSwitch.js';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getRelayConnection, oldRelay, relayPublicBaseUrl } from '../relay/relay.js';
import { businessToday, formatDate, needSettings } from '../revenue/documents.js';
import { formatMoney } from '../revenue/money.js';
import { listProducts } from '../revenue/products.js';
import { getSettings, type Settings } from '../settings/settings.js';
import { audit } from '../team/audit.js';

/**
 * The front door for customers' own AI assistants (ChatGPT, Claude and others): a public page of
 * facts and a few things they may ask for, all through the online relay. Everything is off until
 * the owner switches it on, one by one. What an assistant asks for only ever becomes a request a
 * person decides about (requests.ts); nothing it sends reaches SAM's own AI.
 */
const KEY = 'ai_door';
/** What the relay last took, to send again only what changed. */
const SENT = 'ai_door_sent';

export const DOOR_RULES = ['facts', 'booking', 'quote', 'lookup', 'support'] as const;
export type DoorRule = (typeof DOOR_RULES)[number];

const optionalText = (max: number) => z.string().trim().max(max);
const doorSchema = z
  .object({
    /** The whole door. */
    on: z.boolean(),
    facts: z.boolean(),
    booking: z.boolean(),
    quote: z.boolean(),
    lookup: z.boolean(),
    support: z.boolean(),
    /** Most requests all assistants together may make in a day. */
    perDay: z.number().int().min(1).max(200),
    about: optionalText(2000),
    phone: optionalText(50),
    email: z.union([z.literal(''), z.email().max(254)]),
    website: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(500)]),
    address: z.boolean(),
    hours: z.boolean(),
    prices: z.boolean(),
    /** Products and services to name; one added later stays private until it is picked. */
    productIds: z.array(z.string().min(1).max(64)).max(200),
  })
  .strict();
export type AiDoor = z.infer<typeof doorSchema>;

const CLOSED: AiDoor = {
  on: false,
  facts: false,
  booking: false,
  quote: false,
  lookup: false,
  support: false,
  perDay: 10,
  about: '',
  phone: '',
  email: '',
  website: '',
  address: false,
  hours: false,
  prices: false,
  productIds: [],
};

const readMeta = (ctx: Ctx, key: string): string | undefined =>
  ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(key) as
    string | undefined;
const writeMeta = (ctx: Ctx, key: string, value: string) =>
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(key, value);

export function getAiDoor(ctx: Ctx): AiDoor {
  const saved = readMeta(ctx, KEY);
  return saved === undefined ? CLOSED : doorSchema.parse(JSON.parse(saved));
}

/** Whether assistants may do this now. "Stop all AI" closes the door too. */
export const doorAllows = (ctx: Ctx, rule: DoorRule): boolean => {
  const door = getAiDoor(ctx);
  return door.on && door[rule] && aiStopped(ctx) === null;
};

const RULE_WORDS: Record<DoorRule, string> = {
  facts: 'read facts',
  booking: 'ask for a booking',
  quote: 'ask for a quote',
  lookup: 'look up invoices and orders',
  support: 'write support requests',
};

/** Saves the whole door. Only the owner may (the app's API checks that). */
export function saveAiDoor(ctx: Ctx, input: unknown): AiDoor {
  const v = parseInput(doorSchema, input, 'AI front door');
  if (v.on && !DOOR_RULES.some((r) => v[r])) {
    throw new SamError('VALIDATION', 'Pick at least one thing AI assistants may do');
  }
  writeMeta(ctx, KEY, JSON.stringify(v));
  const may = DOOR_RULES.filter((r) => v[r]).map((r) => RULE_WORDS[r]);
  audit(ctx, {
    action: 'ai_door.saved',
    summary: v.on
      ? `Opened the front door for AI assistants: ${may.join(', ')}`
      : 'Changed the front door for AI assistants, which is closed',
  });
  return v;
}

/** Shuts everything at once; what was picked is kept for another time. */
export function closeAiDoor(ctx: Ctx): AiDoor {
  const door = { ...getAiDoor(ctx), on: false };
  writeMeta(ctx, KEY, JSON.stringify(door));
  audit(ctx, { action: 'ai_door.closed', summary: 'Closed the front door for AI assistants' });
  return door;
}

/* ------------------------------------------------------------------ the facts */

export interface FactSection {
  title: string;
  lines: string[];
}
export interface AiFacts {
  name: string;
  about: string;
  sections: FactSection[];
  /** The same as plain text, in the way llms.txt files are written. */
  text: string;
  /** The same as schema.org structured data. */
  jsonLd: Record<string, unknown>;
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Monday first. */
const inOrder = (days: number[]) => [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function hoursOf(ctx: Ctx, s: Settings): string[] {
  if (s.businessHours === undefined) return [];
  const { days, start, end } = s.businessHours;
  const today = businessToday(ctx);
  const closed = (s.closedDays ?? []).filter((d) => d.date >= today).slice(0, 30);
  return [
    `${inOrder(days)
      .map((d) => DAYS[d] ?? '')
      .join(', ')}: ${start} to ${end} (${s.timezone ?? 'UTC'})`,
    ...closed.map((d) => `Closed on ${formatDate(d.date)}: ${oneLine(d.name)}`),
  ];
}

/** The open booking pages and where customers find them, once the relay is connected. */
export function bookingAddresses(ctx: Ctx): { title: string; minutes: number; address: string }[] {
  const conn = getRelayConnection(ctx);
  if (conn === null) return [];
  return (
    ctx.db
      .prepare(
        `SELECT title, slug, duration_minutes AS minutes FROM booking_pages
         WHERE active = 1 ORDER BY title LIMIT 50`,
      )
      .all() as { title: string; slug: string; minutes: number }[]
  ).map(({ title, slug, minutes }) => ({
    title: oneLine(title),
    minutes,
    address: `${relayPublicBaseUrl(conn)}/book/${slug}`,
  }));
}

/** Exactly what the owner picked, and nothing else. */
export function aiFacts(ctx: Ctx, door: AiDoor = getAiDoor(ctx)): AiFacts {
  const s = needSettings(ctx);
  const picked = new Set(door.productIds);
  const products = listProducts(ctx).filter((p) => picked.has(p.id));
  const hours = door.hours ? hoursOf(ctx, s) : [];
  const contact = [
    ...(door.website === '' ? [] : [`Website: ${door.website}`]),
    ...(door.phone === '' ? [] : [`Phone: ${oneLine(door.phone)}`]),
    ...(door.email === '' ? [] : [`Email: ${door.email}`]),
    ...(door.address ? [`Address: ${oneLine(s.postalAddress)}`] : []),
  ];
  const price = (p: (typeof products)[number]) =>
    `${formatMoney(p.unitPriceCents, p.currency)}${p.taxRateBp > 0 ? ` plus ${String(p.taxRateBp / 100)}% tax` : ''}`;
  const about = (p: (typeof products)[number]) => oneLine(p.description ?? '').slice(0, 300);
  const bookable = door.booking ? bookingAddresses(ctx) : [];
  const sections: FactSection[] = [
    { title: 'Opening hours', lines: hours },
    {
      title: 'Book a time',
      lines: bookable.map((b) => `${b.title}, ${String(b.minutes)} minutes: ${b.address}`),
    },
    {
      title: 'Products and services',
      lines: products.map(
        (p) =>
          oneLine(p.name) +
          (door.prices ? `: ${price(p)}` : '') +
          (about(p) === '' ? '' : ` (${about(p)})`),
      ),
    },
    { title: 'Contact', lines: contact },
    ...(door.prices && products.length > 0
      ? [
          {
            title: 'About these prices',
            lines: ['List prices, for information. Only a quote from the business is an offer.'],
          },
        ]
      : []),
  ].filter((x) => x.lines.length > 0);
  const name = oneLine(s.businessName);
  const text = [
    `# ${name}`,
    ...(door.about === '' ? [] : ['', `> ${oneLine(door.about)}`]),
    ...sections.flatMap((x) => ['', `## ${x.title}`, '', ...x.lines.map((l) => `- ${l}`)]),
    '',
  ].join('\n');
  const jsonLd: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name,
    ...(door.about === '' ? {} : { description: oneLine(door.about) }),
    ...(door.website === '' ? {} : { url: door.website }),
    ...(door.phone === '' ? {} : { telephone: oneLine(door.phone) }),
    ...(door.email === '' ? {} : { email: door.email }),
    ...(door.address ? { address: oneLine(s.postalAddress) } : {}),
    ...(hours.length === 0 || s.businessHours === undefined
      ? {}
      : {
          openingHoursSpecification: {
            '@type': 'OpeningHoursSpecification',
            dayOfWeek: inOrder(s.businessHours.days).map((d) => DAYS[d]),
            opens: s.businessHours.start,
            closes: s.businessHours.end === '24:00' ? '23:59' : s.businessHours.end,
          },
        }),
    ...(products.length + bookable.length === 0
      ? {}
      : {
          makesOffer: [
            ...products.map((p) => ({
              '@type': 'Offer',
              name: oneLine(p.name),
              ...(about(p) === '' ? {} : { description: about(p) }),
              ...(door.prices
                ? { price: (p.unitPriceCents / 100).toFixed(2), priceCurrency: p.currency }
                : {}),
            })),
            ...bookable.map((b) => ({
              '@type': 'Offer',
              url: b.address,
              itemOffered: { '@type': 'Service', name: b.title },
            })),
          ],
        }),
    ...(bookable.length === 0
      ? {}
      : {
          potentialAction: bookable.map((b) => ({
            '@type': 'ReserveAction',
            target: { '@type': 'EntryPoint', urlTemplate: b.address },
            result: { '@type': 'Reservation', name: b.title },
          })),
        }),
  };
  return { name, about: oneLine(door.about), sections, text, jsonLd };
}

/* ------------------------------------------------------------------ telling the relay */

/** Where assistants find it, once the relay is connected. */
export function doorAddresses(ctx: Ctx): { facts: string; text: string; connect: string } | null {
  const conn = getRelayConnection(ctx);
  if (conn === null) return null;
  const base = relayPublicBaseUrl(conn);
  return { facts: `${base}/facts`, text: `${base}/llms.txt`, connect: `${base}/mcp` };
}

/** Asked again this often even when nothing changed, to hear who came by. */
const COUNTS_EVERY_MS = 10 * 60_000;

/**
 * Tells the relay what assistants may do and see, and collects how often they came by. Does
 * nothing until the door was set up once, or when nothing changed in the last minutes.
 */
export async function publishAiDoor(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
  options: { now?: boolean } = {},
): Promise<{ sent: boolean }> {
  const conn = getRelayConnection(ctx);
  if (readMeta(ctx, KEY) === undefined || conn === null || getSettings(ctx) === null) {
    return { sent: false };
  }
  const door = getAiDoor(ctx);
  const on = door.on && aiStopped(ctx) === null;
  const facts = aiFacts(ctx, door);
  const body = JSON.stringify({
    on,
    can: Object.fromEntries(DOOR_RULES.map((r) => [r, door[r]])),
    perDay: door.perDay,
    // Nothing about the business goes there while the door or this part of it is closed.
    facts: on && door.facts ? facts : null,
  });
  const digest = createHash('sha256').update(`${conn.siteId}\n${body}`).digest('hex');
  const sent = JSON.parse(readMeta(ctx, SENT) ?? 'null') as { digest: string; at: string } | null;
  const age = sent === null ? Infinity : ctx.now().getTime() - Date.parse(sent.at);
  if (options.now !== true && sent?.digest === digest && age < COUNTS_EVERY_MS) {
    return { sent: false };
  }
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/ai`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body,
  });
  if (res.status === 404) {
    // An older relay has no door, so a closed one needs nothing.
    if (on) throw oldRelay('AI assistants anything');
    return { sent: false };
  }
  if (!res.ok) {
    throw new SamError(
      'CONFLICT',
      `The relay did not take the changes for AI assistants: ${String(res.status)}`,
    );
  }
  saveVisits(ctx, await res.json().catch(() => null));
  writeMeta(ctx, SENT, JSON.stringify({ digest, at: ctx.now().toISOString() }));
  return { sent: true };
}

const visitsSchema = z.object({
  visits: z
    .array(
      z.object({
        day: z.iso.date(),
        assistant: z.string().min(1).max(60),
        action: z.string().regex(/^[a-z_]{1,40}$/),
        n: z.number().int().positive().max(1_000_000),
      }),
    )
    .max(20_000),
});

/** The relay counts by day, so its newest number replaces the one here. */
function saveVisits(ctx: Ctx, answer: unknown): void {
  const v = visitsSchema.safeParse(answer);
  if (!v.success) return;
  const save = ctx.db.prepare(
    `INSERT INTO assistant_visits (day, assistant, action, visits) VALUES (?, ?, ?, ?)
     ON CONFLICT (day, assistant, action) DO UPDATE SET visits = excluded.visits`,
  );
  ctx.db.transaction(() => {
    for (const x of v.data.visits) save.run(x.day, x.assistant, x.action, x.n);
  })();
}

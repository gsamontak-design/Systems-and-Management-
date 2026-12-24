import { AI_RULES, type AiDoorData, type AiFactsData, type AiRule } from './aiStore.js';
import { assistantName } from './assistantName.js';
import { openPortal, randomToken, seal, sha256Hex } from './crypto.js';
import { escapeHtml } from './html.js';
import { answerMcp, type McpTool, type ToolAnswer } from './mcp.js';
import type { PortalView } from './portal.js';
import type { Route, SiteRequest } from './site.js';
import type { SiteConfig } from './store.js';

/**
 * The front door for customers' own AI assistants: a page of facts, the same as plain text, and
 * a few things they can ask for over MCP (mcp.ts). Only what the owner switched on is there.
 * What is asked for is sealed to the client's app at once, where a person decides; the relay
 * keeps counts by day and, encrypted with the asker's own secret, the answers.
 */

/** Must match the app (packages/core/src/aidoor/requests.ts). */
const AI_ANSWER_INFO = 'sam-ai-v1';
const MAX_MCP_BYTES = 64 * 1024;
const MAX_DOOR_CHARS = 1_000_000;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
const fail = (status: number, message: string) => json(status, { error: { message } });
const notHere = () => fail(404, 'Not found');

/* ------------------------------------------------------------------ the facts page */

/** Web addresses in a line that is already safe HTML, as links to follow. */
const withLinks = (html: string) =>
  html.replace(/https:\/\/[^\s<>"']+/g, (url) => `<a href="${url}">${url}</a>`);

function factsHtml(f: AiFactsData): string {
  const sections = f.sections
    .map(
      (s) =>
        `<h2>${escapeHtml(s.title)}</h2><ul>${s.lines.map((l) => `<li>${withLinks(escapeHtml(l))}</li>`).join('')}</ul>`,
    )
    .join('');
  // Data, not a script: browsers never run it. "<" is written so it can't end the block early.
  const data = JSON.stringify(f.jsonLd).replaceAll('<', '\\u003c');
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(f.name)}</title>` +
    `<script type="application/ld+json">${data}</script>` +
    `<style>body{font:17px/1.6 system-ui,sans-serif;max-width:46rem;margin:6vh auto;padding:0 16px;color:#222}li{overflow-wrap:anywhere}</style>` +
    `</head><body><h1>${escapeHtml(f.name)}</h1>${f.about === '' ? '' : `<p>${escapeHtml(f.about)}</p>`}${sections}</body></html>`
  );
}

/** The facts, counted by what the program that reads them calls itself. */
const factsRoute =
  (type: string, show: (f: AiFactsData) => string): Route =>
  async (req) => {
    const door = req.store.ai.open();
    if (door?.can.facts !== true || door.facts === null) return notHere();
    if (!(await allowed(req, 'ai'))) return fail(429, 'Too many requests. Try again in an hour.');
    const agent = req.request.headers.get('user-agent');
    // People read it in a browser; only programs that say what they are count by name.
    const name = /([\w.-]*(?:bot|gpt|claude|perplexity|crawler|spider)[\w.-]*)/i.exec(agent ?? '');
    req.store.ai.count(
      name === null ? 'A browser, or no name' : assistantName(name[1]),
      'read_facts',
      req.now(),
    );
    return new Response(show(door.facts), {
      headers: {
        ...HEADERS,
        'Content-Type': `${type}; charset=utf-8`,
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      },
    });
  };

const allowed = ({ request, store, now }: SiteRequest, what: 'ai' | 'ai_ask') =>
  store.allowVisitor(request.headers.get('cf-connecting-ip'), what, now());

/* ------------------------------------------------------------------ what can be asked for */

const no = (text: string): ToolAnswer => ({ text, isError: true });

const text = (description: string, maxLength: number) => ({
  type: 'string',
  description,
  maxLength,
});
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

/** The arguments as trimmed text, or what is wrong with them. */
function read(
  args: Record<string, unknown>,
  wanted: Record<string, { max: number; optional?: true }>,
): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const [key, { max, optional }] of Object.entries(wanted)) {
    const v = args[key] ?? '';
    const value = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : null;
    if (value === null) return `"${key}" must be text.`;
    if (value === '' && optional !== true) return `"${key}" is needed.`;
    if (value.length > max) return `"${key}" may have ${String(max)} characters at most.`;
    if (key === 'email' && !EMAIL.test(value)) return 'That is not an email address.';
    out[key] = value;
  }
  return out;
}

const LATER =
  'It usually takes a few minutes, and longer while the business’s computer is off. Nothing is decided until check_request says so.';
const SLOTS_SHOWN = 60;

/** One customer's own page, opened with the private link they gave their assistant. */
async function portalOf(
  { store, now }: SiteRequest,
  link: string,
): Promise<{ token: string; view: PortalView } | null> {
  const token = /(?:^|\/portal\/)([A-Za-z0-9_-]{43})\/?$/.exec(link)?.[1];
  if (token === undefined) return null;
  const entry = store.portalEntry(await sha256Hex(token));
  if (entry === null || entry.expiresAt <= now().toISOString()) return null;
  const plain = await openPortal(token, entry);
  if (plain === null) return null;
  const view = JSON.parse(plain) as PortalView;
  // A plan's own link shows a plan, not a customer's requests.
  return view.kind === 'plan' ? null : { token, view };
}
const BAD_LINK =
  'That private link does not work or has expired. The customer can ask the business for a new one.';

function tools(req: SiteRequest, config: SiteConfig, door: AiDoorData): McpTool[] {
  const { store, now } = req;
  /** Seals a request for the app. `ref` opens the answer; only the asker gets it. */
  const pass = async (body: Record<string, unknown>, counts = true): Promise<ToolAnswer | null> => {
    if (!(await allowed(req, 'ai_ask'))) return no('Too many requests. Try again in an hour.');
    const sealed = JSON.stringify(await seal(config.publicKey, JSON.stringify(body)));
    // Counted after the last wait, so many at once can't get past the limit.
    if (counts && !store.ai.takeAsk(door.perDay, now())) {
      return no(
        'The business takes no more requests from AI assistants today. Try again tomorrow, or contact it directly.',
      );
    }
    return store.push('ai', sealed, now().toISOString()) ? null : no('Please try again later.');
  };
  const askFor = async (body: Record<string, unknown>, done: string): Promise<ToolAnswer> => {
    const ref = randomToken();
    return (
      (await pass({ ...body, ref })) ?? {
        text: `${done}\nReference: ${ref}\nKeep the reference private and use it with check_request to hear the answer. ${LATER}`,
      }
    );
  };
  const person = {
    name: text('The customer’s name', 100),
    email: text('The customer’s email address, where the business answers', 254),
  };

  const all: Record<AiRule, McpTool[]> = {
    facts: [
      {
        name: 'get_business_facts',
        title: 'Read facts about the business',
        description: `Opening hours, services, prices and contact details ${config.businessName} chose to share.`,
        inputSchema: schema({}),
        reads: true,
        run: () => Promise.resolve({ text: door.facts?.text ?? 'No facts are shared right now.' }),
      },
    ],
    booking: [
      {
        name: 'find_free_times',
        title: 'Find free times',
        description:
          'Lists what can be booked and the free times. Use a time exactly as it is listed in ask_for_booking.',
        inputSchema: schema({
          page: text('Only this booking page, by its short name', 60),
          from: text('Only times from this day on, like 2026-12-31', 10),
        }),
        reads: true,
        run: (args) => {
          const v = read(args, {
            page: { max: 60, optional: true },
            from: { max: 10, optional: true },
          });
          if (typeof v === 'string') return Promise.resolve(no(v));
          const pages = store.bookingPages().filter((p) => v.page === '' || p.page.slug === v.page);
          return Promise.resolve({
            text:
              pages.length === 0
                ? 'Nothing can be booked online right now.'
                : pages
                    .map(({ page: p, timeZone }) => {
                      const free = p.slots.filter((s) => s.start.slice(0, 10) >= (v.from ?? ''));
                      return [
                        `${p.title} (page: ${p.slug}, ${String(p.durationMinutes)} minutes${p.location === null ? '' : `, ${p.location}`})`,
                        ...(p.pay === undefined ? [] : ['A deposit is asked for this one.']),
                        ...free
                          .slice(0, SLOTS_SHOWN)
                          .map((s) => `- ${s.start} = ${s.day}, ${s.time} (${timeZone})`),
                        ...(free.length === 0 ? ['No free times.'] : []),
                        ...(free.length > SLOTS_SHOWN
                          ? ['There are more. Ask again with a later "from".']
                          : []),
                      ].join('\n');
                    })
                    .join('\n\n'),
          });
        },
      },
      {
        name: 'ask_for_booking',
        title: 'Ask for a booking',
        description:
          'Asks the business for one of the free times. This is a request: the time is not kept and nothing is booked until the business says yes. Ask the customer first.',
        inputSchema: schema(
          {
            page: text('The page’s short name from find_free_times', 60),
            start: text('The start time exactly as listed by find_free_times', 40),
            ...person,
            note: text('Anything the business should know', 2000),
          },
          ['page', 'start', 'name', 'email'],
        ),
        reads: false,
        run: async (args, assistant) => {
          const v = read(args, {
            page: { max: 60 },
            start: { max: 40 },
            name: { max: 100 },
            email: { max: 254 },
            note: { max: 2000, optional: true },
          });
          if (typeof v === 'string') return no(v);
          const found = store.bookingPage(v.page ?? '');
          if (found?.page.slots.some((s) => s.start === v.start) !== true) {
            return no('That time is not free. Use find_free_times again.');
          }
          return askFor(
            { type: 'booking', assistant, ...v },
            'The business got the request. It is not booked yet.',
          );
        },
      },
    ],
    quote: [
      {
        name: 'ask_for_quote',
        title: 'Ask for a quote',
        description:
          'Passes on what the customer wants a price for. A person at the business looks at it. No price is given or promised here. Ask the customer first.',
        inputSchema: schema(
          {
            ...person,
            phone: text('The customer’s phone number', 50),
            what: text('What the customer needs, with sizes, amounts and dates', 5000),
          },
          ['name', 'email', 'what'],
        ),
        reads: false,
        run: async (args, assistant) => {
          const v = read(args, {
            name: { max: 100 },
            email: { max: 254 },
            phone: { max: 50, optional: true },
            what: { max: 5000 },
          });
          return typeof v === 'string'
            ? no(v)
            : askFor(
                { type: 'quote', assistant, ...v },
                'The business got the request for a quote. This is not a price or an offer.',
              );
        },
      },
    ],
    lookup: [
      {
        name: 'ask_for_code',
        title: 'Ask for a one-time code',
        description:
          'First step to look up an invoice or order: if the address belongs to a customer, the business emails them a code. Ask the customer first.',
        inputSchema: schema({ email: person.email }, ['email']),
        reads: false,
        run: async (args, assistant) => {
          const v = read(args, { email: { max: 254 } });
          return typeof v === 'string'
            ? no(v)
            : // The same words for everybody: this must not tell who is a customer.
              askFor(
                { type: 'code', assistant, ...v },
                'If this address is on file, a code is on its way to it. It works for 10 minutes. Then use look_up with the reference and the code the customer reads out.',
              );
        },
      },
      {
        name: 'look_up',
        title: 'Look up an invoice or order',
        description:
          'Second step: gives the business the code the customer got by email. The answer comes with check_request.',
        inputSchema: schema(
          {
            reference: text('The reference from ask_for_code', 43),
            code: text('The code from the customer’s email', 20),
            number: text('One invoice or order, like INV-1001; leave out for the newest', 40),
          },
          ['reference', 'code'],
        ),
        reads: false,
        run: async (args) => {
          const v = read(args, {
            reference: { max: 43 },
            code: { max: 20 },
            number: { max: 40, optional: true },
          });
          if (typeof v === 'string') return no(v);
          const ref = v.reference ?? '';
          if (!SECRET.test(ref)) return no('That is not a reference from ask_for_code.');
          const failed = await pass({ type: 'lookup', ref, code: v.code, number: v.number }, false);
          if (failed !== null) return failed;
          // What was said about an earlier code no longer counts.
          store.ai.dropAnswer(await sha256Hex(ref));
          return {
            text: `The code was passed on. Use check_request with the same reference in a minute or two. ${LATER}`,
          };
        },
      },
    ],
    support: [
      {
        name: 'read_support_requests',
        title: 'Read the customer’s support requests',
        description:
          'Shows the customer’s own support requests and the business’s answers. Needs the private link the business emailed the customer; that link also opens their quotes and invoices, so use it only with their permission.',
        inputSchema: schema(
          {
            private_link: text('The customer’s private link', 500),
            request_number: text('Only this request, with more of its messages', 12),
          },
          ['private_link'],
        ),
        reads: true,
        run: async (args) => {
          const v = read(args, {
            private_link: { max: 500 },
            request_number: { max: 12, optional: true },
          });
          if (typeof v === 'string') return no(v);
          const mine = await portalOf(req, v.private_link ?? '');
          if (mine === null) return no(BAD_LINK);
          const one = v.request_number === '' ? null : Number(v.request_number?.replace('#', ''));
          const shown = mine.view.tickets.filter((t) => one === null || t.number === one);
          return {
            text:
              shown.length === 0
                ? 'There is no such support request.'
                : shown
                    .slice(0, 10)
                    .map((t) =>
                      [
                        `#${String(t.number)} ${t.subject} (${t.status})`,
                        ...t.messages
                          .slice(one === null ? -3 : -20)
                          .map(
                            (m) =>
                              `- ${m.at} ${m.from === 'you' ? 'Customer' : 'Business'}: ${one === null ? m.body.slice(0, 1000) : m.body}`,
                          ),
                      ].join('\n'),
                    )
                    .join('\n\n'),
          };
        },
      },
      {
        name: 'write_support_request',
        title: 'Write to support',
        description:
          'Passes on a new support request, or an answer to one, for the customer. Needs their private link. Ask the customer first.',
        inputSchema: schema(
          {
            private_link: text('The customer’s private link', 500),
            subject: text('For a new request: what it is about', 300),
            request_number: text('For an answer: the number of the request', 12),
            message: text('The message', 5000),
          },
          ['private_link', 'message'],
        ),
        reads: false,
        run: async (args, assistant) => {
          const v = read(args, {
            private_link: { max: 500 },
            subject: { max: 300, optional: true },
            request_number: { max: 12, optional: true },
            message: { max: 5000 },
          });
          if (typeof v === 'string') return no(v);
          const mine = await portalOf(req, v.private_link ?? '');
          if (mine === null) return no(BAD_LINK);
          const ticket =
            v.request_number === '' ? null : Number(v.request_number?.replace('#', ''));
          if (ticket === null && v.subject === '') {
            return no('Give a "subject" for a new request, or the "request_number" to answer one.');
          }
          if (ticket !== null && !mine.view.tickets.some((t) => t.number === ticket)) {
            return no('There is no such support request.');
          }
          return askFor(
            {
              type: 'support',
              assistant,
              token: mine.token,
              subject: v.subject,
              ticket,
              text: v.message,
            },
            'The business got the message.',
          );
        },
      },
    ],
  };
  const answers: McpTool = {
    name: 'check_request',
    title: 'Hear the answer to a request',
    description: 'Tells what became of a request, by the reference you got when you asked.',
    inputSchema: schema({ reference: text('The reference', 43) }, ['reference']),
    reads: true,
    run: async (args) => {
      const v = read(args, { reference: { max: 43 } });
      if (typeof v === 'string') return no(v);
      const ref = v.reference ?? '';
      const entry = store.ai.answer(await sha256Hex(ref), now());
      const plain = entry === null ? null : await openPortal(ref, entry, AI_ANSWER_INFO);
      return {
        text:
          plain === null
            ? `There is no answer for this reference yet. ${LATER}`
            : String(JSON.parse(plain)),
      };
    },
  };
  const open = AI_RULES.filter((r) => door.can[r]).flatMap((r) => all[r]);
  return door.can.booking || door.can.quote || door.can.lookup || door.can.support
    ? [...open, answers]
    : open;
}

/* ------------------------------------------------------------------ the addresses */

export const aiRoutes: { method: string; pattern: RegExp; run: Route }[] = [
  { method: 'GET', pattern: /^\/facts$/, run: factsRoute('text/html', factsHtml) },
  { method: 'GET', pattern: /^\/llms\.txt$/, run: factsRoute('text/plain', (f) => f.text) },
  {
    method: 'POST',
    pattern: /^\/mcp$/,
    run: async (req, config) => {
      const { request, store, now } = req;
      const door = store.ai.open();
      if (door === null) return notHere();
      // Assistants are no web pages: a page that tries is up to something with someone's browser.
      if (request.headers.get('origin') !== null) return fail(403, 'Not from a web page');
      if (!(await allowed(req, 'ai'))) return fail(429, 'Too many requests. Try again in an hour.');
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_MCP_BYTES) return fail(413, 'Too big');
      return answerMcp(request, new TextDecoder().decode(body), {
        name: config.businessName,
        instructions: `You are talking to ${config.businessName}. Everything you ask for goes to a person there, who decides. Never tell the customer something is booked, agreed or priced before check_request says so.`,
        tools: tools(req, config, door).map((t) => ({
          ...t,
          run: (args, assistant) => {
            store.ai.count(assistant, t.name, now());
            return t.run(args, assistant);
          },
        })),
      });
    },
  },
];

/* ------------------------------------------------------------------ the client's app */

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

function cleanFacts(v: unknown): AiFactsData | null {
  const f = v as Partial<AiFactsData> | null | undefined;
  if (
    !isText(f?.name, 200) ||
    !isText(f.about, 2000) ||
    !isText(f.text, 200_000) ||
    typeof f.jsonLd !== 'object' ||
    !Array.isArray(f.sections) ||
    !f.sections.every(
      (s) =>
        isText(s.title, 200) && Array.isArray(s.lines) && s.lines.every((l) => isText(l, 2000)),
    )
  ) {
    return null;
  }
  return {
    name: f.name,
    about: f.about,
    text: f.text,
    jsonLd: f.jsonLd,
    sections: f.sections.map((s) => ({ title: s.title, lines: s.lines })),
  };
}

/** PUT /ai: the rules and facts, answered with the visits. POST /ai: answers for assistants. */
export async function aiOwner({ request, store, now }: SiteRequest): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_DOOR_CHARS) return fail(413, 'Too big');
  let body: Record<string, unknown> | null;
  try {
    body = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    body = null;
  }
  if (request.method === 'PUT') {
    const can = body?.can as Record<string, unknown> | undefined;
    const perDay = body?.perDay;
    const facts = body?.facts === null ? null : cleanFacts(body?.facts);
    if (
      typeof body?.on !== 'boolean' ||
      typeof perDay !== 'number' ||
      !Number.isInteger(perDay) ||
      perDay < 1 ||
      perDay > 200 ||
      (facts === null && body.facts !== null)
    ) {
      return fail(400, 'Needs on, can, perDay (1 to 200) and facts');
    }
    store.ai.save({
      on: body.on,
      can: Object.fromEntries(AI_RULES.map((r) => [r, can?.[r] === true])) as Record<
        AiRule,
        boolean
      >,
      perDay,
      facts,
    });
    return json(200, { ok: true, visits: store.ai.visits(now()) });
  }
  if (request.method === 'POST') {
    const answers = Array.isArray(body?.answers)
      ? (body.answers as Record<string, unknown>[])
      : null;
    if (
      answers === null ||
      answers.length > 200 ||
      !answers.every(
        (a) =>
          isText(a.id, 64) &&
          HASH.test(a.id) &&
          isText(a.expiresAt, 30) &&
          isText(a.iv, 40) &&
          isText(a.ct, 20_000),
      )
    ) {
      return fail(400, 'Needs answers');
    }
    for (const a of answers) {
      store.ai.saveAnswer(
        { id: String(a.id), expiresAt: String(a.expiresAt), iv: String(a.iv), ct: String(a.ct) },
        now(),
      );
    }
    return json(200, { ok: true });
  }
  return fail(405, 'Method not allowed');
}

import { aiOwner, aiRoutes } from './aiDoor.js';
import {
  MAX_SURVEYS_BYTES,
  readSurveys,
  surveyAnswers,
  surveyForm,
  type SurveyData,
} from './ask.js';
import {
  fromBase64Url,
  hmacSha256Hex,
  openFile,
  openPortal,
  CHECK_INFO,
  PAY_INFO,
  HELPER_INFO,
  QUOTE_INFO,
  randomToken,
  safeEqual,
  seal,
  sha256Hex,
} from './crypto.js';
import {
  FORM_FILE,
  MAX_CHAT_MESSAGES,
  type BookingPageData,
  type BookingQuestion,
  type PayPage,
  type BookingSlot,
  type FormStateData,
  type HelpArticle,
  type LandingPageData,
  type PortalEntry,
  type PortalTable,
  SERVICE_STATES,
  type SiteConfig,
  type SiteStore,
  type StatusPageData,
} from './store.js';
import { HELPER_PHOTOS, helperChecks, helperHtml, type HelperView } from './helperPage.js';
import { MAX_FORM_FILES, readUploadForm, type UploadedFile } from './formUpload.js';
import { downloadHeaders, fileKind, fileName, MAX_CHAT_FILE_BYTES, toBase64 } from './chatFiles.js';
import { ownName, pickLanguage, putRight } from './helpWords.js';
import { FORM_LOGIC } from './formLogic.js';
import { choicesHtml, pickedCents, pickedIds, type QuotePage } from './quoteChoices.js';
import { checkHtml, payHtml, type CheckPage, type InvoicePayPage } from './documentPages.js';
import {
  isWithdrawInfo,
  readWithdrawal,
  WITHDRAW_TITLE,
  withdrawConfirm,
  withdrawForm,
  withdrawReceipt,
  withdrawTrouble,
  type WithdrawInfo,
} from './withdrawPage.js';
import { escapeHtml } from './html.js';
import { robotAgent } from './robots.js';
import {
  codeFits,
  finishedHtml,
  MAX_CODE_TRIES,
  openSigning,
  SIGN_GONE,
  signDocument,
  signHtml,
} from './signing.js';
import { documentHtml, portalHtml, type PortalView } from './portal.js';
import { estimateText, isFormPrice } from './formPrice.js';
import { isReview, reviewScript, type ReviewData } from './reviewBlock.js';
import { isPopup, popupScript } from './popup.js';
import { cleanVisit, trackScript } from './track.js';
import { chatWidgetScript } from './widget.js';

/**
 * Everything one client's site does on the relay. The Worker in front decides who is
 * asking (`scope`) and only then hands the request here:
 *   public  anyone on the internet: email opens and clicks, unsubscribe, forms, webhooks
 *   owner   the client's own app, with its pull key: collect and clear the inbox
 *   admin   Sam, with the admin token: set a new site up
 */
export type Scope = 'public' | 'owner' | 'admin';

export interface SiteRequest {
  request: Request;
  scope: Scope;
  /** The path inside the site, e.g. "/t/o/abc". */
  path: string;
  store: SiteStore;
  now: () => Date;
  /** Asks the client's app what the webhook that just came in is answered; null: the usual. */
  hookReply?: () => Promise<Response | null>;
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};
const PIXEL = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (c) => c.charCodeAt(0),
);
const MAX_FORM_BYTES = 32 * 1024;
const MAX_HOOK_BYTES = 64 * 1024;
const MAX_CHAT_TEXT = 2000;
const CHAT_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-chat-secret, x-file-name',
  'Access-Control-Max-Age': '86400',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra },
  });
}

const fail = (status: number, message: string, extra: Record<string, string> = {}) =>
  json(status, { error: { message } }, extra);

function page(status: number, title: string, inner: string, images = ''): Response {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `<style>body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#222}` +
    `button{font:inherit;padding:.6em 1.4em;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}</style>` +
    `</head><body>${inner}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; ${images}form-action 'self'; frame-ancestors 'none'`,
    },
  });
}

const HELP_STYLE =
  `<style>body{font:17px/1.6 system-ui,sans-serif;max-width:46rem;margin:6vh auto;padding:0 16px;color:#222}` +
  `a{color:#1d4ed8}h1{line-height:1.25}ul.k{list-style:none;padding:0}ul.k li{margin:.4em 0}` +
  `input[type=search]{font:inherit;width:100%;max-width:28rem;padding:.5em;border:1px solid #bbb;border-radius:8px}` +
  `button{font:inherit;padding:.4em 1.1em;margin-right:.4em;border-radius:8px;border:1px solid #222;background:#fff;cursor:pointer}` +
  `.m{color:#666;font-size:14px}</style>`;

/**
 * Help centre pages. The article HTML comes from the client's app; these pages may run no
 * scripts at all and are sandboxed, so even a tampered article can't harm visitors.
 */
function helpPage(status: number, title: string, inner: string, language = 'en'): Response {
  const html =
    `<!doctype html><html lang="${language}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
    `${HELP_STYLE}</head><body>${inner}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...BASE_HEADERS,
      'Cache-Control': 'public, max-age=60',
      Vary: 'Accept-Language',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; frame-ancestors 'none'; sandbox allow-forms",
    },
  });
}

const UTM_MARKER = '<!--sam:utm-->';
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'] as const;

/**
 * A landing page. Its HTML comes from the client's app, already made safe; like the help
 * centre it is sandboxed and may run no scripts, except the relay's own FORM_LOGIC when a
 * form has questions that depend on an earlier answer. The link's utm_ tags go into each form on
 * the page as hidden fields, so a sign-up shows which campaign brought it.
 */
function landingPage(
  p: Pick<LandingPageData, 'title' | 'description' | 'accent' | 'html'>,
  utm: Record<string, string>,
  cookie: string | null,
  /** When the page was shown, signed (see shownAt). */
  shown: string,
  /** Google's id of the click on an ad that led here, or an empty text. */
  gclid: string,
): Response {
  const nonce = / data-sam-(if|any|step)[=>\s]/.test(p.html) ? randomToken(16) : null;
  const times = `<input type="hidden" name="_at" value="${shown}">`;
  const hidden = Object.entries(utm)
    .map(([k, v]) => `<input type="hidden" name="_utm_${k}" value="${escapeHtml(v)}">`)
    .concat(gclid === '' ? [] : `<input type="hidden" name="_gclid" value="${gclid}">`)
    .join('');
  const accent = /^#[0-9a-fA-F]{6}$/.test(p.accent) ? p.accent : '#1d4ed8';
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(p.title)}</title>` +
    (p.description === null
      ? ''
      : `<meta name="description" content="${escapeHtml(p.description)}">` +
        `<meta property="og:description" content="${escapeHtml(p.description)}">`) +
    `<meta property="og:title" content="${escapeHtml(p.title)}">` +
    `<style>body{font:18px/1.6 system-ui,sans-serif;max-width:44rem;margin:6vh auto;padding:0 16px;color:#1f2937}` +
    `h1{font-size:2.3em;line-height:1.15;margin:.2em 0 .4em}h2{line-height:1.25}a{color:${accent}}` +
    `img{max-width:100%;height:auto;border-radius:12px}hr{border:0;border-top:1px solid #e5e7eb;margin:2em 0}` +
    `a.b,button{display:inline-block;font:inherit;padding:.65em 1.5em;border-radius:10px;border:0;background:${accent};color:#fff;text-decoration:none;cursor:pointer}` +
    `.f{background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:1em 1.25em;margin:1.5em 0}` +
    `input,textarea,select{font:inherit;width:100%;box-sizing:border-box;padding:.5em;border:1px solid #cbd5e1;border-radius:8px}` +
    `input[type=checkbox]{width:auto}</style>` +
    `</head><body>${p.html.split(UTM_MARKER).join(hidden + times)}` +
    (nonce === null
      ? ''
      : `<script nonce="${nonce}">${FORM_LOGIC}\ndocument.querySelectorAll('form').forEach(samForm)</script>`) +
    `</body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Type': 'text/html; charset=utf-8',
      ...(cookie === null ? {} : { 'Set-Cookie': cookie }),
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; frame-ancestors 'none'; sandbox allow-forms allow-popups allow-top-navigation-by-user-activation" +
        (nonce === null ? '' : ` allow-scripts; script-src 'nonce-${nonce}'`),
    },
  });
}

/**
 * Which version of a page test this visitor gets: the one they had before (kept in a cookie
 * that says nothing else), or one of the two by the toss of a coin.
 */
function pickVersion(
  request: Request,
  slug: string,
  testId: string,
): { version: 'a' | 'b'; cookie: string | null } {
  const name = `sam_test_${slug}`;
  const had = (request.headers.get('cookie') ?? '')
    .split(/;\s*/)
    .find((c) => c.startsWith(`${name}=${testId}.`))
    ?.slice(-1);
  if (had === 'a' || had === 'b') return { version: had, cookie: null };
  const version = (crypto.getRandomValues(new Uint8Array(1))[0] ?? 0) % 2 === 0 ? 'a' : 'b';
  return {
    version,
    cookie: `${name}=${testId}.${version}; Max-Age=${String(90 * 86_400)}; HttpOnly; Secure; SameSite=Lax`,
  };
}

const PORTAL_STYLE =
  `<style>body{font:17px/1.55 system-ui,sans-serif;max-width:46rem;margin:5vh auto;padding:0 16px;color:#222}` +
  `section{border:1px solid #e5e7eb;border-radius:12px;padding:.8em 1.1em;margin:1.2em 0}` +
  `.s{display:inline-block;font-size:14px;background:#eef2ff;border-radius:99px;padding:.1em .7em}` +
  `.msg{white-space:pre-wrap;margin:.6em 0;padding:.6em .9em;border-radius:10px;background:#f3f4f6}` +
  `.team{background:#ecfdf5}.m{color:#666;font-size:14px}` +
  `.late{background:#fee2e2}.done{text-decoration:line-through}.note{white-space:pre-wrap}` +
  `ul{list-style:none;padding:0}li{border-top:1px solid #e5e7eb;padding:.7em 0}li:first-child{border:0}` +
  `li p{margin:.4em 0 0}.row{display:flex;flex-wrap:wrap;gap:.6em 1.2em;align-items:center}h3{margin:1.2em 0 .3em}` +
  `.b{display:inline-block;background:#222;color:#fff;text-decoration:none;border-radius:8px;padding:.4em 1.1em}` +
  `li,h1,h2,td{overflow-wrap:anywhere}label{display:block;margin:.5em 0}.wide{overflow-x:auto}` +
  `table{width:100%;border-collapse:collapse}td,th{text-align:right;padding:.45em .3em;border-bottom:1px solid #e5e7eb;vertical-align:top}` +
  `td:first-child,thead th:first-child{text-align:left}dl{display:grid;grid-template-columns:auto 1fr;gap:.2em 1em}dd{margin:0}` +
  `@media print{.np{display:none}}` +
  `textarea,input,select{font:inherit;width:100%;box-sizing:border-box;padding:.5em;border:1px solid #bbb;border-radius:8px}` +
  `button{font:inherit;padding:.5em 1.2em;margin-top:.4em;border-radius:8px;border:0;background:#222;color:#fff;cursor:pointer}` +
  `.q{background:#fff;color:#222;border:1px solid #888}</style>`;

function portalPage(status: number, title: string, inner: string): Response {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">` +
    `<title>${escapeHtml(title)}</title>${PORTAL_STYLE}</head><body>${inner}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; sandbox allow-forms allow-downloads",
    },
  });
}

const PORTAL_GONE = '<h1>This link has expired</h1><p>Ask us for a new link.</p>';

/** The customer's page, if their link is genuine and still valid. */
async function openPortalFor(
  store: SiteRequest['store'],
  token: string,
  now: Date,
): Promise<{ entry: PortalEntry; view: PortalView } | null> {
  const entry = store.portalEntry(await sha256Hex(token));
  if (entry === null || entry.expiresAt <= now.toISOString()) return null;
  const plain = await openPortal(token, entry);
  if (plain === null) return null;
  try {
    return { entry, view: JSON.parse(plain) as PortalView };
  } catch {
    return null;
  }
}

const HELPER_GONE = '<h1>This link does not work any more</h1><p>Ask who sent it to you.</p>';

/** The job a helper's link opens. */
async function helperView(store: SiteStore, token: string, now: Date): Promise<HelperView | null> {
  const entry = store.portalEntry(await sha256Hex(token), 'helpers');
  if (entry === null || entry.expiresAt <= now.toISOString()) return null;
  const plain = await openPortal(token, entry, HELPER_INFO);
  return plain === null ? null : (JSON.parse(plain) as HelperView);
}

const CHECK_TITLE = 'Check an invoice or quote';

/** What a document's code or an invoice's pay link opens. */
async function sealedPage<T>(
  store: SiteStore,
  secret: string,
  info: string,
  now: Date,
): Promise<T | null> {
  const entry = store.portalEntry(await sha256Hex(secret), 'checks');
  if (entry === null || entry.expiresAt <= now.toISOString()) return null;
  const plain = await openPortal(secret, entry, info);
  return plain === null ? null : (JSON.parse(plain) as T);
}

const WITHDRAW_OFF =
  '<h1>This page is not in use</h1><p>Please write to the business you bought from.</p>';
/** The page to withdraw on; null while the owner has not switched it on. */
function withdrawInfo(store: SiteStore): WithdrawInfo | null {
  const saved = store.choice('withdraw') ?? '';
  return saved === '' ? null : (JSON.parse(saved) as WithdrawInfo);
}

async function checkPage(req: SiteRequest, typed: string, action: string): Promise<Response> {
  if (!(await allowed(req, 'check'))) {
    return portalPage(
      429,
      CHECK_TITLE,
      '<h1>Too many tries</h1><p>Please try again in an hour.</p>',
    );
  }
  // The printed code has no I, L or O, so those are slips for 1 and 0.
  const code = typed
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  const found = await sealedPage<CheckPage>(req.store, code, CHECK_INFO, req.now());
  return portalPage(found === null ? 404 : 200, CHECK_TITLE, checkHtml(action, found, true));
}

const DOCUMENT_ID = /^[0-9a-f]{64}$/;
/** Must match MAX_LIVE_FILE_LINKS in packages/core/src/crm/fileLinks.ts. */
const MAX_DOCUMENTS = 50;
/** Must match core/service/portalFiles.ts. */
const MAX_PORTAL_FILES = 200;
/** A 10 MB file, encrypted, with its name. */
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024 + 4096;
const DOCUMENT_GONE =
  '<h1>This link no longer works</h1><p>It has expired or was turned off. Ask for a new link.</p>';

/** A shared file whose link is on, still valid and uploaded. */
async function liveDocument(store: SiteStore, token: string, now: Date): Promise<string | null> {
  const id = await sha256Hex(token);
  const doc = store.document(id);
  return doc?.ready === true && doc.expiresAt > now.toISOString() ? id : null;
}

const STATE_WORDS: Record<StatusPageData['services'][number]['state'], string> = {
  working: 'Working',
  slow: 'Slow',
  down: 'Not working',
  maintenance: 'Planned maintenance',
};
const minute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

/** The status page's contents: only text the app published, all of it escaped. */
function statusHtml(p: StatusPageData): string {
  const incident = (i: StatusPageData['incidents'][number]) =>
    `<h3>${escapeHtml(i.title)}</h3><p class="m">${
      i.service === null ? '' : `${escapeHtml(i.service)} · `
    }started ${minute(i.startedAt)}${
      i.resolvedAt === null ? '' : ` · solved ${minute(i.resolvedAt)}`
    }</p><ul class="k">${i.updates
      .map((u) => `<li><span class="m">${minute(u.at)}</span><br>${escapeHtml(u.message)}</li>`)
      .join('')}</ul>`;
  const open = p.incidents.filter((i) => i.resolvedAt === null);
  const past = p.incidents.filter((i) => i.resolvedAt !== null);
  const fine = open.length === 0 && p.services.every((s) => s.state === 'working');
  return (
    `<h1>${escapeHtml(p.title)}</h1>` +
    `<p><strong>${fine ? 'Everything is working.' : 'We know about a problem or planned work. Details are below.'}</strong></p>` +
    (p.services.length === 0
      ? ''
      : `<ul class="k">${p.services
          .map(
            (s) =>
              `<li><strong>${escapeHtml(s.name)}</strong>: ${STATE_WORDS[s.state]}${
                s.description === null || s.description === ''
                  ? ''
                  : `<br><span class="m">${escapeHtml(s.description)}</span>`
              }</li>`,
          )
          .join('')}</ul>`) +
    (open.length === 0 ? '' : `<h2>Happening now</h2>${open.map(incident).join('')}`) +
    (past.length === 0 ? '' : `<h2>Solved recently</h2>${past.map(incident).join('')}`) +
    `<p class="m">Last updated ${minute(p.updatedAt)}</p>`
  );
}

/** Simple word matching over the published articles, best first. */
function searchHelp(articles: HelpArticle[], query: string): HelpArticle[] {
  const typed = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12);
  if (typed.length === 0) return [];
  const long = typed.filter((w) => w.length > 3);
  const words = putRight(articles, long.length === 0 ? typed : long);
  return articles
    .map((a) => {
      const title = a.title.toLowerCase();
      const text = a.text.toLowerCase();
      const score = words.reduce(
        (sum, w) => sum + (title.includes(w) ? 3 : 0) + (text.includes(w) ? 1 : 0),
        0,
      );
      return { a, score };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, 20)
    .map((x) => x.a);
}

/** The other languages a help page can be read in, each by its own name. */
function languageLinks(now: string, all: string[], page: string): string {
  if (all.length < 2) return '';
  return `<p class="m">${all
    .map((l) =>
      l === now
        ? `<strong lang="${l}">${escapeHtml(ownName(l))}</strong>`
        : `<a href="${escapeHtml(page)}?lang=${l}" lang="${l}" hreflang="${l}">${escapeHtml(ownName(l))}</a>`,
    )
    .join(' · ')}</p>`;
}

const LANGUAGE = /^[a-z]{2}$/;
const areVersions = (v: unknown): boolean =>
  Array.isArray(v) &&
  v.length <= 30 &&
  (v as Record<string, unknown>[]).every(
    (x) =>
      LANGUAGE.test(String(x.language)) &&
      typeof x.title === 'string' &&
      typeof x.html === 'string' &&
      typeof x.text === 'string' &&
      typeof x.old === 'boolean',
  );

const MAX_HELP_BYTES = 3 * 1024 * 1024;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const BAD_CARD =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to the invoice email instead.</p>';
const BAD_SURVEY =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to the email instead.</p>';
const BAD_CONFIRM =
  '<h1>This link doesn’t work</h1><p>It may be more than a week old or copied wrongly. Fill in the form again to get a new one.</p>';
const BAD_LINK =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. To stop emails, reply to any email with “unsubscribe”.</p>';

const SCALES = {
  csat: {
    min: 1,
    max: 5,
    question: 'How satisfied are you with our help?',
    ends: '1 = very unhappy, 5 = very happy',
  },
  nps: {
    min: 0,
    max: 10,
    question: 'How likely are you to recommend us to a friend?',
    ends: '0 = not at all likely, 10 = extremely likely',
  },
} as const;

/** The survey answer page: the number picked in the email, a comment box and Send. */
function surveyPage(survey: 'csat' | 'nps', picked: number | null, business: string): Response {
  const s = SCALES[survey];
  let options = '';
  for (let n = s.min; n <= s.max; n++) {
    options +=
      `<label style="display:inline-block;margin:3px;padding:.4em .6em;border:1px solid #ccc;border-radius:6px">` +
      `<input type="radio" name="s" value="${String(n)}" required${n === picked ? ' checked' : ''}> ${String(n)}</label>`;
  }
  return page(
    200,
    'Your answer',
    `<h1>${escapeHtml(s.question)}</h1><form method="post"><p>${options}</p>` +
      `<p style="font-size:14px;color:#666">${escapeHtml(s.ends)}</p>` +
      `<p><label>Anything to add? (optional)<br><textarea name="comment" maxlength="2000" rows="4" style="width:100%;font:inherit"></textarea></label></p>` +
      `<button type="submit">Send</button></form><p style="font-size:14px;color:#666">${escapeHtml(business)}</p>`,
  );
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const MAX_BOOKING_BYTES = 3 * 1024 * 1024;
const BAD_BOOKING =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to your confirmation email instead.</p>';

/** The free times as boxes to pick from, grouped by day. */
function timesHtml(slots: BookingSlot[], picked?: string): string {
  const days = new Map<string, string[]>();
  for (const slot of slots) {
    const list = days.get(slot.day) ?? [];
    const left = slot.left === undefined ? '' : ` (${String(slot.left)} left)`;
    list.push(
      `<label class="t"><input type="radio" name="start" value="${escapeHtml(slot.start)}" required${slot.start === picked ? ' checked' : ''}> ${escapeHtml(slot.time)}${left}</label>`,
    );
    days.set(slot.day, list);
  }
  return [...days]
    .map(([day, list]) => `<h2>${escapeHtml(day)}</h2><p>${list.join('')}</p>`)
    .join('');
}
const TIMES_STYLE = `<style>body{margin:6vh auto}h2{font-size:1em;margin:1.2em 0 .3em}.t{display:inline-block;margin:3px;padding:.3em .6em;border:1px solid #ccc;border-radius:6px}`;

/** The survey behind a link: signed for one person, or open to everybody. */
async function surveyOf(store: SiteStore, config: SiteConfig, link: string) {
  if (!link.includes('.')) return store.survey(link);
  const p = await verifyToken(config.trackingKey, link);
  return p?.kind === 'ask' ? store.survey(p.survey) : null;
}
const NO_SURVEY = () =>
  page(
    404,
    'Survey closed',
    '<h1>This survey is closed</h1><p>Or the link was copied wrongly. Thank you for wanting to help.</p>',
  );
const askPage = (
  status: number,
  survey: SurveyData,
  business: string,
  notice = '',
  typed: Record<string, string> = {},
) =>
  page(
    status,
    survey.name,
    `<p style="color:#666">${escapeHtml(business)}</p><h1>${escapeHtml(survey.name)}</h1>` +
      (survey.intro === null ? '' : `<p>${escapeHtml(survey.intro)}</p>`) +
      (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
      surveyForm(survey, escapeHtml, typed),
  );

const isShort = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max;
const isBookingHost = (v: unknown): boolean => {
  const x = (v ?? {}) as Record<string, unknown>;
  return (
    isShort(x.id, 60) &&
    isShort(x.name, 200) &&
    (x.photo === null ||
      (isShort(x.photo, 40_000) &&
        /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(x.photo)))
  );
};
const isBookingQuestion = (v: unknown): boolean => {
  const x = (v ?? {}) as Record<string, unknown>;
  return (
    isShort(x.key, 40) &&
    /^[a-z][a-z0-9_]*$/.test(x.key) &&
    isShort(x.label, 200) &&
    isShort(x.type, 20) &&
    typeof x.required === 'boolean' &&
    (x.options === undefined ||
      (Array.isArray(x.options) &&
        x.options.length <= 50 &&
        x.options.every((o) => isShort(o, 100))))
  );
};

const isAddOn = (v: unknown): boolean => {
  const x = (v ?? {}) as Record<string, unknown>;
  return (
    isShort(x.name, 60) &&
    Number.isInteger(x.minutes) &&
    Number(x.minutes) >= 0 &&
    (x.price === null || isShort(x.price, 40))
  );
};
const isPayPage = (v: unknown): v is PayPage => {
  const x = (v ?? {}) as Record<string, unknown>;
  return (
    typeof x.url === 'string' &&
    x.url.length <= 500 &&
    /^https:\/\/[^\s?#"<>]+$/.test(x.url) &&
    typeof x.label === 'string' &&
    x.label.trim() !== '' &&
    x.label.length <= 40
  );
};
/** The pay page for one visitor: the reference says afterwards who paid. */
const payUrl = (pay: PayPage, ref: string) => `${pay.url}?client_reference_id=${ref}`;
const payButton = (pay: PayPage, ref: string) =>
  `<p><a href="${escapeHtml(payUrl(pay, ref))}" style="display:inline-block;padding:.6em 1.2em;background:#222;color:#fff;border-radius:6px;text-decoration:none">Pay ${escapeHtml(pay.label)} by card</a></p>` +
  '<p style="color:#666;font-size:15px">You pay on a page of Stripe, the payment company.</p>';

/**
 * What the booking page says, as schema.org data for search engines and AI assistants: who, what,
 * and where to book. Only what the page shows, and the business's facts where its owner shares
 * those. Data, not a script: browsers never run it.
 */
function bookingData(
  p: BookingPageData,
  business: string,
  address: string,
  facts: Record<string, unknown> | null,
): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: business,
    ...facts,
    makesOffer: {
      '@type': 'Offer',
      url: address,
      itemOffered: {
        '@type': 'Service',
        name: p.title,
        ...(p.description === null ? {} : { description: p.description }),
      },
    },
    ...(p.slots.length === 0
      ? { potentialAction: undefined }
      : {
          potentialAction: {
            '@type': 'ReserveAction',
            target: { '@type': 'EntryPoint', urlTemplate: address },
            result: { '@type': 'Reservation', name: p.title },
          },
        }),
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`;
}

/** The person named in the page's address, when they are on it. */
const hostIn = (p: BookingPageData, url: string): string | undefined => {
  const id = new URL(url).searchParams.get('with');
  return p.hosts?.find((h) => h.id === id)?.id;
};
/** Only the times this person can take; everything when nobody was chosen. */
const timesOf = (slots: BookingSlot[], who: string | undefined): BookingSlot[] =>
  who === undefined ? slots : slots.filter((s) => s.hosts?.includes(who) !== false);

/** The services chosen to add, from the page's address. */
const addedIn = (p: BookingPageData, url: string) => {
  const names = new URL(url).searchParams.getAll('add');
  return (p.addOns ?? []).filter((a) => names.includes(a.name));
};
type AddOns = NonNullable<BookingPageData['addOns']>;
const minutesOf = (added: AddOns) => added.reduce((sum, a) => sum + a.minutes, 0);
/** Only times with room for what is added. Room comes in steps of 15 (core's bookingMore.ts). */
const longEnough = (slots: BookingSlot[], added: AddOns, who: string | undefined) => {
  const need = Math.ceil(minutesOf(added) / 15) * 15;
  return need === 0 ? slots : slots.filter((s) => (s.rooms?.[who ?? ''] ?? 0) >= need);
};
/** The page's address with other choices in it. */
const choicesQuery = (who: string | undefined, added: AddOns): string => {
  const q = new URLSearchParams(who === undefined ? {} : { with: who });
  for (const a of added) q.append('add', a.name);
  return `?${q.toString()}`;
};

/** Tick boxes for more services. Works without scripts: the button shows the times that fit. */
function addOnsHtml(p: BookingPageData, who: string | undefined, added: AddOns): string {
  if (p.addOns === undefined) return '';
  return (
    '<form method="get"><fieldset><legend><h2>Would you like anything else?</h2></legend>' +
    (who === undefined ? '' : `<input type="hidden" name="with" value="${escapeHtml(who)}">`) +
    p.addOns
      .map(
        (a) =>
          `<label><input type="checkbox" name="add" value="${escapeHtml(a.name)}"${added.includes(a) ? ' checked' : ''}> ` +
          `${escapeHtml([a.name, ...(a.minutes === 0 ? [] : [`${String(a.minutes)} minutes more`]), ...(a.price === null ? [] : [a.price])].join(', '))}</label><br>`,
      )
      .join('') +
    '</fieldset><button type="submit">Show times that fit</button></form>'
  );
}

/** Asks for a day that is full. */
function waitHtml(p: BookingPageData, typed: Record<string, string>): string {
  if (p.waiting === undefined) return '';
  const was = (key: string) => escapeHtml(typed[key] ?? '');
  return (
    '<hr><form method="post"><h2 id="wait">No time that suits you?</h2>' +
    '<p>Tell us the day. When a time comes free, <strong>we book it for you</strong> and email you at once. You can cancel with one press.</p>' +
    `<p><label>The day<br><input type="date" name="wait_day" min="${escapeHtml(p.waiting)}" value="${was('wait_day')}" required></label></p>` +
    '<p><label>When on that day?<br><select name="wait_part"><option value="any">Any time</option><option value="morning">Morning</option><option value="afternoon">Afternoon</option></select></label></p>' +
    `<p><label>Your name<br><input type="text" name="name" value="${was('name')}" maxlength="200" required autocomplete="name"></label></p>` +
    `<p><label>Your email<br><input type="email" name="email" value="${was('email')}" maxlength="254" required autocomplete="email"></label></p>` +
    '<button type="submit" name="do" value="wait">Put me on the list</button></form>'
  );
}

/** Links to see the times of one person, or of anyone. Works without scripts. */
function hostsHtml(p: BookingPageData, who: string | undefined, added: AddOns): string {
  if (p.hosts === undefined) return '';
  const link = (id: string | undefined, name: string, photo: string | null) =>
    `<a href="${escapeHtml(choicesQuery(id, added))}"${id === who ? ' aria-current="true"' : ''}>` +
    (photo === null ? '' : `<img src="${escapeHtml(photo)}" alt="" width="40" height="40">`) +
    `${escapeHtml(name)}</a>`;
  return (
    '<h2>Who would you like to see?</h2><p class="who">' +
    [link(undefined, 'Anyone', null), ...p.hosts.map((h) => link(h.id, h.name, h.photo))].join('') +
    '</p>'
  );
}

/** One question of a booking page, with what was typed before. */
function questionHtml(q: BookingQuestion, typed: Record<string, string>): string {
  const name = `q_${q.key}`;
  const was = typed[q.type === 'choices' ? `${name}[]` : name] ?? '';
  const need = q.required ? ' required' : '';
  const label = `${escapeHtml(q.label)}${q.required ? '' : ' (optional)'}`;
  const boxes = (type: string, options: string[]) =>
    `<fieldset><legend>${label}</legend>${options
      .map(
        (o) =>
          `<label><input type="${type}" name="${name}[]" value="${escapeHtml(o)}"${was.split('\n').includes(o) ? ' checked' : ''}> ${escapeHtml(o)}</label><br>`,
      )
      .join('')}</fieldset>`;
  if (q.type === 'choices') return boxes('checkbox', q.options ?? []);
  if (q.type === 'checkbox') {
    return `<p><label><input type="checkbox" name="${name}" value="yes"${was === 'yes' ? ' checked' : ''}${need}> ${label}</label></p>`;
  }
  if (q.type === 'select') {
    const options = (q.options ?? [])
      .map((o) => `<option${o === was ? ' selected' : ''}>${escapeHtml(o)}</option>`)
      .join('');
    return `<p><label>${label}<br><select name="${name}"${need}><option value="">Choose…</option>${options}</select></label></p>`;
  }
  if (q.type === 'textarea') {
    return `<p><label>${label}<br><textarea name="${name}" maxlength="5000" rows="3"${need}>${escapeHtml(was)}</textarea></label></p>`;
  }
  const type = { phone: 'tel', number: 'number', date: 'date', email: 'email' }[q.type] ?? 'text';
  return `<p><label>${label}<br><input type="${type}" name="${name}" value="${escapeHtml(was)}" maxlength="500"${type === 'number' ? ' step="any"' : ''}${need}></label></p>`;
}

/** The answers by question, or the label of a required one that has none. */
function answersOf(
  p: BookingPageData,
  fields: Record<string, string>,
): { answers: Record<string, string> } | { missing: string } {
  const answers: Record<string, string> = {};
  for (const q of p.questions ?? []) {
    const key = q.type === 'choices' ? `${q.key}[]` : q.key;
    const said = fields[`q_${key}`]?.trim() ?? '';
    if (said !== '') answers[key] = said;
    else if (q.required) return { missing: q.label };
  }
  return { answers };
}

/** The booking page: free times grouped by day, then name, email and a note. */
function bookingPage(
  status: number,
  p: BookingPageData,
  timeZone: string,
  business: string,
  /** When the page was shown, signed (see shownAt). */
  shown: string,
  notice = '',
  /** What the visitor already typed, so asking again costs them nothing. */
  typed: Record<string, string> = {},
  /** For programs that read the page (see bookingData). */
  data = '',
  /** The person whose times are shown. */
  who?: string,
  /** The services added. */
  added: AddOns = [],
): Response {
  const slots = longEnough(timesOf(p.slots, who), added, who);
  const was = (key: string) => escapeHtml(typed[key] ?? '');
  const times =
    slots.length === 0
      ? '<p>There are no free times right now. Please check back soon.</p>'
      : timesHtml(slots, typed.start);
  const meta = [
    `${String(p.durationMinutes + minutesOf(added))} minutes`,
    ...(p.location === null ? [] : [p.location]),
    ...(p.pay === undefined ? [] : [`${p.pay.label} to pay when you book`]),
    `times in ${timeZone}`,
  ];
  return page(
    status,
    p.title,
    data +
      TIMES_STYLE +
      `input:not([type=radio]):not([type=checkbox]),select,textarea{font:inherit;width:100%;padding:.4em;border:1px solid #bbb;border-radius:6px;box-sizing:border-box}fieldset{border:0;padding:0;margin:0 0 1em}.who a{display:inline-block;margin:3px;padding:.4em .7em;border:1px solid #ccc;border-radius:6px;color:#222;text-decoration:none}.who a[aria-current]{border-color:#222;font-weight:600}.who img{border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:.5em}</style>` +
      `<p style="color:#666">${escapeHtml(business)}</p><h1>${escapeHtml(p.title)}</h1>` +
      (p.description === null ? '' : `<p>${escapeHtml(p.description)}</p>`) +
      `<p style="color:#666;font-size:15px">${escapeHtml(meta.join(' · '))}</p>` +
      (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
      hostsHtml(p, who, added) +
      addOnsHtml(p, who, added) +
      (slots.length === 0
        ? times
        : `<form method="post">${times}` +
          `<p><label>Your name<br><input type="text" name="name" value="${was('name')}" maxlength="200" required autocomplete="name"></label></p>` +
          `<p><label>Your email<br><input type="email" name="email" value="${was('email')}" maxlength="254" required autocomplete="email"></label></p>` +
          (p.questions ?? []).map((q) => questionHtml(q, typed)).join('') +
          `<p><label>Anything we should know? (optional)<br><textarea name="note" maxlength="2000" rows="3">${was('note')}</textarea></label></p>` +
          (p.fee === undefined ? '' : `<p>${escapeHtml(p.fee)}</p>`) +
          `<input type="hidden" name="_at" value="${shown}"><button type="submit">Book</button></form>`) +
      waitHtml(p, typed),
    p.hosts === undefined ? '' : 'img-src data:; ',
  );
}

/** The customer's own page for a booking: pick another free time, or cancel. */
function changeBookingPage(
  status: number,
  store: SiteStore,
  config: SiteConfig,
  { page: slug, host }: { page?: string; host?: string },
  notice = '',
): Response {
  const found = slug === undefined ? null : store.bookingPage(slug);
  const times = timesOf(found?.page.slots ?? [], host);
  return page(
    status,
    'Change your booking',
    `${TIMES_STYLE}</style><h1>Change your booking with ${escapeHtml(config.businessName)}</h1>` +
      (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
      (found === null || times.length === 0
        ? ''
        : `<p><a href="#cancel">Cancel it instead</a></p><form method="post"><h2>Move it to another time</h2><p style="color:#666;font-size:15px">times in ${escapeHtml(found.timeZone)}</p>` +
          `${timesHtml(times)}<button type="submit" name="do" value="move">Move my booking</button></form><hr>`) +
      `<h2 id="cancel">Cancel your booking?</h2><form method="post"><button type="submit">Yes, cancel it</button></form>`,
  );
}

const BAD_QUOTE =
  '<h1>This link doesn’t work</h1><p>It may have been copied wrongly. You can reply to the quote email instead.</p>';

/** The choices on a quote, if it has any and the app has sent them. */
async function quoteChoices(store: SiteStore, token: string, now: Date): Promise<QuotePage | null> {
  const entry = store.portalEntry(await sha256Hex(token), 'quotes');
  if (entry === null || entry.expiresAt <= now.toISOString()) return null;
  const plain = await openPortal(token, entry, QUOTE_INFO);
  return plain === null ? null : (JSON.parse(plain) as QuotePage);
}

/** The quote answer page: the customer's name, an optional note, Accept or Decline. */
function quotePage(
  status: number,
  label: string,
  business: string,
  notice = '',
  o: {
    choices?: string;
    name?: string;
    note?: string;
    /** A picture the browser asks for when a person really opens the page (scanners don't). */
    seen?: string;
    preview?: boolean;
  } = {},
): Response {
  return page(
    status,
    'Your quote',
    `<p style="color:#666">${escapeHtml(business)}</p><h1>Your quote</h1>` +
      (label === '' ? '' : `<p><strong>${escapeHtml(label)}</strong></p>`) +
      (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
      `<form method="post">${o.choices ?? ''}` +
      (o.preview === true
        ? `<p><strong>This is a preview.</strong> Your customer types their name here, and accepts or declines.</p></form>`
        : `<p><label>Your name<br><input type="text" name="name" value="${escapeHtml(o.name ?? '')}" maxlength="200" required autocomplete="name" style="font:inherit;width:100%;padding:.4em;box-sizing:border-box"></label></p>` +
          `<p><label>Anything to add? (optional)<br><textarea name="note" maxlength="2000" rows="3" style="font:inherit;width:100%;box-sizing:border-box">${escapeHtml(o.note ?? '')}</textarea></label></p>` +
          `<p><button type="submit" name="decision" value="accept">Accept quote</button> ` +
          `<button type="submit" name="decision" value="decline" style="background:#fff;color:#222;border:1px solid #222">Decline</button></p></form>`) +
      (o.seen === undefined ? '' : `<img src="${escapeHtml(o.seen)}" alt="" width="1" height="1">`),
    "img-src 'self' data:; ",
  );
}

/** An email topic in a person's own preferences link (core's channels/preferenceLink.ts). */
interface LinkTopic {
  key: string;
  name: string;
  on: boolean;
}

export type TokenPayload =
  | { kind: 'open'; contactId: string; messageId: string }
  | { kind: 'click'; contactId: string; messageId: string; url: string }
  | { kind: 'unsubscribe'; contactId: string; messageId: string; topics?: LinkTopic[] }
  | { kind: 'survey'; contactId: string; messageId: string; survey: 'csat' | 'nps' }
  | { kind: 'booking'; contactId: string; messageId: string; page?: string; host?: string }
  | { kind: 'quote'; contactId: string; messageId: string; label: string }
  | { kind: 'confirm'; contactId: string; messageId: string; expiresAt: string }
  | { kind: 'card'; contactId: string; messageId: string }
  | { kind: 'ask'; contactId: string; messageId: string; survey: string };

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** Checks a tracking code made by the client's app (same format as SAM's core). */
export async function verifyToken(
  trackingKey: string,
  token: string,
): Promise<TokenPayload | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || token.length > 4096) return null;
  const body = token.slice(0, dot);
  if (!safeEqual(token.slice(dot + 1), await hmacSha256Hex(trackingKey, body))) return null;
  const bytes = fromBase64Url(body);
  if (bytes === null) return null;
  let p: unknown;
  try {
    p = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (typeof p !== 'object' || p === null) return null;
  const o = p as Record<string, unknown>;
  if (!isText(o.contactId) || !isText(o.messageId)) return null;
  const base = { contactId: o.contactId, messageId: o.messageId };
  if (o.kind === 'quote') {
    return { kind: 'quote', ...base, label: typeof o.label === 'string' ? o.label : '' };
  }
  if (o.kind === 'unsubscribe' && Array.isArray(o.topics)) {
    const topics = (o.topics as (Record<string, unknown> | null)[]).flatMap((t) =>
      isText(t?.key) && isText(t.name) ? [{ key: t.key, name: t.name, on: t.on === true }] : [],
    );
    return { kind: 'unsubscribe', ...base, topics };
  }
  if (o.kind === 'open' || o.kind === 'unsubscribe' || o.kind === 'card')
    return { kind: o.kind, ...base };
  if (o.kind === 'ask' && isText(o.survey)) return { kind: 'ask', ...base, survey: o.survey };
  if (o.kind === 'booking')
    return {
      kind: 'booking',
      ...base,
      ...(isText(o.page) ? { page: o.page } : {}),
      ...(isText(o.host) ? { host: o.host } : {}),
    };
  if (o.kind === 'confirm' && isText(o.expiresAt))
    return { kind: 'confirm', ...base, expiresAt: o.expiresAt };
  if (o.kind === 'survey' && (o.survey === 'csat' || o.survey === 'nps'))
    return { kind: 'survey', ...base, survey: o.survey };
  if (o.kind === 'click' && isText(o.url)) {
    try {
      const u = new URL(o.url);
      if (u.protocol === 'https:' || u.protocol === 'http:')
        return { kind: 'click', ...base, url: o.url };
    } catch {
      return null;
    }
  }
  return null;
}

/** Reads a body up to a size limit, or returns null if it's bigger. */
async function readLimited(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > max) return null;
  const buf = await request.arrayBuffer();
  return buf.byteLength > max ? null : new TextDecoder().decode(buf);
}

/** Form fields from a urlencoded or JSON body: plain text only, sensible sizes. */
function parseFormFields(contentType: string, raw: string): Record<string, string> | null {
  let entries: [string, unknown][];
  if (contentType.includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      entries = Object.entries(parsed);
    } catch {
      return null;
    }
  } else if (contentType.includes('application/x-www-form-urlencoded')) {
    entries = [...new URLSearchParams(raw).entries()];
  } else {
    return null;
  }
  return checkedFields(entries);
}

/** Plain text answers of a sensible number and size, or null. */
function checkedFields(entries: [string, unknown][]): Record<string, string> | null {
  if (entries.length > 50) return null;
  const fields: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k.length > 100) return null;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    const s = String(v);
    // "key[]" is a question with several answers: one on each line.
    const earlier = k.endsWith('[]') ? fields[k] : undefined;
    const all = earlier === undefined ? s : `${earlier}\n${s}`;
    if (all.length > 5000) return null;
    fields[k] = all;
  }
  return fields;
}

const wantsJson = (r: Request) => (r.headers.get('accept') ?? '').includes('application/json');

const TOO_MANY = 'That was a lot in a short time. Please try again in an hour.';
/** Cloudflare sets this header itself, so a visitor can't choose it. */
const allowed = (
  { request, store, now }: SiteRequest,
  what: 'form' | 'chat' | 'booking' | 'visit' | 'file' | 'live' | 'check' | 'withdraw',
) => store.allowVisitor(request.headers.get('cf-connecting-ip'), what, now());

/** The time a page was shown, signed, to tell how long filling it in took. */
async function shownAt(config: SiteConfig, now: Date): Promise<string> {
  const at = String(now.getTime());
  return `${at}.${await hmacSha256Hex(config.trackingKey, `shown:${at}`)}`;
}
/** Milliseconds since the page was shown; 0 when the time was tampered with. */
async function tookSince(config: SiteConfig, shown: string, now: Date): Promise<number> {
  const at = shown.slice(0, Math.max(0, shown.indexOf('.')));
  return safeEqual(shown, await shownAt(config, new Date(Number(at) || 0)))
    ? now.getTime() - Number(at)
    : 0;
}
/** Quicker than this and a program filled it in. */
const TOO_FAST_MS = 2000;

/** The name a robot gives, to send along with its open or click; undefined for anyone else. */
const robotName = (r: Request): string | undefined => {
  const agent = r.headers.get('user-agent');
  return robotAgent(agent) === null ? undefined : agent?.slice(0, 200);
};

export type Route = (req: SiteRequest, config: SiteConfig, param: string) => Promise<Response>;

const publicRoutes: { method: string; pattern: RegExp; run: Route }[] = [
  ...aiRoutes,
  {
    method: 'GET',
    pattern: /^\/t\/o\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      if ((await verifyToken(config.trackingKey, token))?.kind === 'open') {
        store.push('open', token, now().toISOString(), robotName(request));
      }
      // Always the pixel, so a bad code reveals nothing.
      return new Response(PIXEL, {
        status: 200,
        headers: { ...BASE_HEADERS, 'Content-Type': 'image/gif' },
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/t\/c\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      const payload = await verifyToken(config.trackingKey, token);
      if (payload?.kind !== 'click')
        return page(400, 'Link not valid', '<h1>This link doesn’t work</h1>');
      store.push('click', token, now().toISOString(), robotName(request));
      return new Response(null, {
        status: 302,
        headers: { ...BASE_HEADERS, Location: payload.url },
      });
    },
  },
  {
    // Shows a button first: email security scanners open every link in an email.
    method: 'GET',
    pattern: /^\/u\/([A-Za-z0-9_.-]+)$/,
    run: async (_req, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'unsubscribe') return page(400, 'Link not valid', BAD_LINK);
      const name = escapeHtml(config.businessName);
      if (p.topics !== undefined && p.topics.length > 0) {
        // Twin of the app's own page (server/src/server.ts), with what the link itself carries.
        return page(
          200,
          'Email preferences',
          `<h1>Your email preferences</h1><p>Choose which emails you get from ${name}. The ticks show your choices when this link was made.</p>` +
            `<form method="post"><input type="hidden" name="choice" value="topics">` +
            p.topics
              .map(
                (t) =>
                  `<p><label><input type="checkbox" name="topic" value="${escapeHtml(t.key)}"${t.on ? ' checked' : ''}> <strong>${escapeHtml(t.name)}</strong></label></p>`,
              )
              .join('') +
            `<p><button type="submit">Save my choices</button></p></form>` +
            `<form method="post"><p>Or stop all marketing emails from ${name}: <button type="submit">Unsubscribe from all</button></p></form>`,
        );
      }
      return page(
        200,
        'Unsubscribe',
        `<h1>Unsubscribe?</h1><p>You will stop getting marketing emails from ${escapeHtml(config.businessName)}.</p>` +
          `<form method="post"><button type="submit">Unsubscribe</button></form>`,
      );
    },
  },
  {
    // The button above, and one-click unsubscribe from the inbox (RFC 8058).
    method: 'POST',
    pattern: /^\/u\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'unsubscribe') return page(400, 'Link not valid', BAD_LINK);
      // Anything but the topics form stops every marketing email, as the inbox's button must.
      const form = new URLSearchParams((await readLimited(request, 32 * 1024)) ?? '');
      if (p.topics !== undefined && form.get('choice') === 'topics') {
        const ticked = new Set(form.getAll('topic'));
        const keys = (on: boolean) =>
          (p.topics ?? []).filter((t) => ticked.has(t.key) === on).map((t) => t.key);
        const data = JSON.stringify({ token, on: keys(true), off: keys(false) });
        return store.push('topics', data, now().toISOString())
          ? page(
              200,
              'Preferences saved',
              '<h1>Thanks, your choices are saved</h1><p>You can change them again from the same link.</p>',
            )
          : page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      if (!store.push('unsubscribe', token, now().toISOString())) {
        return page(
          503,
          'Try again',
          '<h1>Please try again later</h1><p>Or reply to the email with “unsubscribe”.</p>',
        );
      }
      return page(
        200,
        'Unsubscribed',
        `<h1>You’re unsubscribed</h1><p>You won’t get marketing emails from ${escapeHtml(config.businessName)} any more.</p>`,
      );
    },
  },
  {
    // A double opt-in link. Like unsubscribe, nothing happens until the button is pressed.
    // Twin of the app's /c/ pages (server/src/server.ts); core's confirmOptIn applies it.
    method: 'GET',
    pattern: /^\/c\/([A-Za-z0-9_.-]+)$/,
    run: async ({ now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'confirm' || now().toISOString() > p.expiresAt) {
        return page(400, 'Link not valid', BAD_CONFIRM);
      }
      return page(
        200,
        'Confirm your email',
        `<h1>Get emails from ${escapeHtml(config.businessName)}?</h1>` +
          `<form method="post"><button type="submit">Yes, send me emails</button></form>`,
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/c\/([A-Za-z0-9_.-]+)$/,
    run: async ({ store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'confirm' || now().toISOString() > p.expiresAt) {
        return page(400, 'Link not valid', BAD_CONFIRM);
      }
      if (!store.push('confirm', token, now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      return page(
        200,
        'Confirmed',
        `<h1>Thanks, you’re confirmed</h1><p>You’ll get emails from ${escapeHtml(config.businessName)}.</p>`,
      );
    },
  },
  {
    method: 'OPTIONS',
    pattern: /^\/f\/([a-z0-9][a-z0-9_-]{0,63})$/,
    run: () =>
      Promise.resolve(new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...CORS } })),
  },
  {
    method: 'POST',
    pattern: /^\/f\/([a-z0-9][a-z0-9_-]{0,63})$/,
    run: async (req, config, formId) => {
      const { request, store, now } = req;
      const say = (status: number, title: string, message: string) =>
        wantsJson(request)
          ? fail(status, message, CORS)
          : page(status, title, `<h1>${title}</h1><p>${escapeHtml(message)}</p>`);
      const type = request.headers.get('content-type') ?? '';
      let fields: Record<string, string> | null;
      let files: UploadedFile[] = [];
      if (type.includes('multipart/form-data')) {
        // Before a big body is read, the same limits as below.
        const closed = store.formClosed(formId, now());
        if (closed !== null) return say(410, 'This form is closed', closed);
        if (!(await allowed(req, 'file'))) return say(429, 'Please wait a little', TOO_MANY);
        const got = await readUploadForm(request, store.formState(formId)?.files ?? []);
        if ('status' in got) return say(got.status, got.title, got.message);
        fields = checkedFields(got.entries);
        files = got.files;
      } else {
        const raw = await readLimited(request, MAX_FORM_BYTES);
        if (raw === null) return fail(413, 'The form is too big', CORS);
        fields = parseFormFields(type, raw);
      }
      if (fields === null) return fail(400, 'The form could not be read', CORS);
      // A hidden field real people never fill in; bots do. Pretend it worked.
      const trap = fields._hp;
      delete fields._hp;
      // What the relay measured itself counts, not what the visitor's browser says.
      if (fields._at !== undefined) {
        fields._took = String(await tookSince(config, fields._at, now()));
        delete fields._at;
      }
      // Only the relay gives out a pay page's reference.
      delete fields._pay;
      const pay = store.formState(formId)?.pay;
      const ref = randomToken(18);
      if (pay !== undefined) fields._pay = ref;
      if (trap === undefined || trap === '') {
        if (!(await allowed(req, 'form'))) return say(429, 'Please wait a little', TOO_MANY);
        // Each file is sealed on its own; the entry says which ones belong to it.
        const kept = files.map((f) => ({ ...f, id: `${FORM_FILE}${randomToken(18)}` }));
        const boxes: ArrayBuffer[] = [];
        for (const f of kept) {
          const inside = JSON.stringify({ name: f.name, data: toBase64(f.bytes) });
          const box = JSON.stringify(await seal(config.publicKey, inside));
          boxes.push(new TextEncoder().encode(box).buffer);
        }
        const came = kept.map(({ key, id, name, bytes }) => ({
          key,
          id,
          name,
          size: bytes.length,
        }));
        const sealed = await seal(
          config.publicKey,
          JSON.stringify({ formId, fields, ...(came.length === 0 ? {} : { files: came }) }),
        );
        // Looked up after the last wait, so the last place can't go twice.
        const closed = store.formClosed(formId, now());
        if (closed !== null) return say(410, 'This form is closed', closed);
        const saved = boxes.every((box, i) => store.addPortalUpload(kept[i]?.id ?? '', box, now()));
        if (!saved || !store.push('form', JSON.stringify(sealed), now().toISOString())) {
          for (const f of kept) store.dropPortalUpload(f.id);
          return saved
            ? fail(503, 'Please try again later', CORS)
            : say(503, 'Please try again later', 'Too many files are waiting.');
        }
        store.countEntry(formId);
      }
      const price = store.formState(formId)?.price;
      const estimate = price === undefined ? null : estimateText(price, fields);
      const says =
        estimate === null
          ? ''
          : `<p style="font-size:22px"><strong>Your estimate: ${escapeHtml(estimate)}</strong></p><p>This is an estimate, not an offer. We look at your answers and send you the real price.</p>${
              price?.book == null
                ? ''
                : `<p><a href="${escapeHtml(`../book/${price.book}`)}">Book a time</a></p>`
            }`;
      return wantsJson(request)
        ? json(
            202,
            {
              ok: true,
              ...(pay === undefined ? {} : { pay: payUrl(pay, ref) }),
              ...(estimate === null ? {} : { estimate }),
            },
            CORS,
          )
        : page(
            200,
            'Thank you',
            pay === undefined
              ? `<h1>Thank you!</h1><p>We got your details.</p>${says}`
              : `<h1>Thank you!</h1><p>We got your details.</p>${says}<p>One step is left:</p>${payButton(pay, ref)}`,
          );
    },
  },
  {
    method: 'POST',
    pattern: /^\/hooks\/([A-Za-z0-9]{1,64})$/,
    run: async ({ request, store, now, hookReply }, config, hookId) => {
      const body = await readLimited(request, MAX_HOOK_BYTES);
      if (body === null) return fail(413, 'Too big');
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          hookId,
          body,
          signature: request.headers.get('x-sam-signature'),
          delivery: request.headers.get('x-sam-delivery'),
        }),
      );
      // The client's app checks the signature when it collects this.
      if (!store.push('hook', JSON.stringify(sealed), now().toISOString())) {
        return fail(503, 'Please try again later');
      }
      return (await hookReply?.()) ?? json(202, { ok: true });
    },
  },
  {
    // Texts sent to the business's number (Twilio). The app checks Twilio's signature, which
    // covers this exact address, when it collects the text.
    method: 'POST',
    pattern: /^\/sms$/,
    run: async ({ request, store, now }, config) => {
      const body = await readLimited(request, MAX_HOOK_BYTES);
      if (body === null) return fail(413, 'Too big');
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          url: request.headers.get('x-sam-relay-url') ?? request.url,
          body,
          signature: request.headers.get('x-twilio-signature'),
        }),
      );
      if (!store.push('sms', JSON.stringify(sealed), now().toISOString())) {
        return fail(503, 'Please try again later');
      }
      // An empty answer: no automatic reply text.
      return new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', {
        status: 200,
        headers: { ...BASE_HEADERS, 'Content-Type': 'text/xml; charset=utf-8' },
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/chat\.js$/,
    run: ({ store }, config) =>
      Promise.resolve(
        new Response(chatWidgetScript(config.businessName, store.choice('chat_ai') === 'yes'), {
          status: 200,
          headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*',
          },
        }),
      ),
  },
  {
    method: 'GET',
    pattern: /^\/popup\/([a-z0-9][a-z0-9_-]{0,63})\.js$/,
    run: ({ store, now }, _config, formId) => {
      const popup = store.formClosed(formId, now()) === null ? store.popup(formId) : null;
      // Turned off: an empty script, so the business's website shows no error.
      return Promise.resolve(
        new Response(popup === null ? '/* This pop-up is off. */' : popupScript(popup), {
          status: 200,
          headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*',
          },
        }),
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/reviews\.js$/,
    run: ({ store }) =>
      Promise.resolve(
        new Response(reviewScript(JSON.parse(store.choice('reviews') ?? '[]') as ReviewData[]), {
          status: 200,
          headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*',
          },
        }),
      ),
  },
  {
    method: 'GET',
    pattern: /^\/track\.js$/,
    run: () =>
      Promise.resolve(
        new Response(trackScript(), {
          status: 200,
          headers: {
            ...BASE_HEADERS,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*',
          },
        }),
      ),
  },
  {
    method: 'OPTIONS',
    pattern: /^\/(?:visit|live)$/,
    run: () =>
      Promise.resolve(new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...CORS } })),
  },
  {
    // A page visit on the business's website, from someone who agreed to it (see track.ts).
    method: 'POST',
    pattern: /^\/visit$/,
    run: async (req, config) => {
      const { request, store, now } = req;
      if (request.headers.get('dnt') === '1' || request.headers.get('sec-gpc') === '1') {
        return json(202, { ok: true }, CORS);
      }
      const visit = cleanVisit(await readLimited(request, 8 * 1024));
      if (visit === null) return fail(400, 'Not a page visit', CORS);
      if (!(await allowed(req, 'visit'))) return fail(429, TOO_MANY, CORS);
      const sealed = await seal(config.publicKey, JSON.stringify(visit));
      store.push('visit', JSON.stringify(sealed), now().toISOString());
      return json(202, { ok: true }, CORS);
    },
  },
  {
    // The same visitor is still on a page, or has just left it. Kept for a few minutes only.
    method: 'POST',
    pattern: /^\/live$/,
    run: async (req, config) => {
      const { request, store, now } = req;
      const raw = await readLimited(request, 8 * 1024);
      const visit = cleanVisit(raw);
      if (visit === null) return fail(400, 'Not a page visit', CORS);
      if (request.headers.get('dnt') !== '1' && request.headers.get('sec-gpc') !== '1') {
        if (!(await allowed(req, 'live'))) return fail(429, TOO_MANY, CORS);
        const id = await hmacSha256Hex(config.trackingKey, `live:${visit.visitor}`);
        if ((JSON.parse(raw ?? '') as { gone?: unknown }).gone === true) store.leftLive(id);
        else {
          const sealed = await seal(config.publicKey, JSON.stringify(visit));
          store.seenLive(id, JSON.stringify(sealed), now());
        }
      }
      return json(202, { ok: true }, CORS);
    },
  },
  {
    method: 'OPTIONS',
    pattern: /^\/chat(?:\/[A-Za-z0-9_-]{1,64}(?:\/file(?:\/[A-Za-z0-9_-]{1,64})?)?)?$/,
    run: () =>
      Promise.resolve(
        new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...CHAT_CORS } }),
      ),
  },
  {
    // A visitor's chat message. The first one starts a chat and gets a secret back, which
    // the visitor's browser keeps to read the replies.
    method: 'POST',
    pattern: /^\/chat$/,
    run: async (req, config) => {
      const { request, store, now } = req;
      const raw = await readLimited(request, 8 * 1024);
      if (raw === null) return fail(413, 'The message is too long', CHAT_CORS);
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          throw new Error('not an object');
        body = parsed as Record<string, unknown>;
      } catch {
        return fail(400, 'The message could not be read', CHAT_CORS);
      }
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      // "Yes, that helped" has no words of its own.
      const solved = body.solved === true && typeof body.chat === 'string';
      if ((text === '' && !solved) || text.length > MAX_CHAT_TEXT) {
        return fail(400, `Messages are 1 to ${String(MAX_CHAT_TEXT)} characters`, CHAT_CORS);
      }
      const short = (v: unknown, max: number) =>
        typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null;
      if (typeof body.took === 'number' && body.took < TOO_FAST_MS) {
        return fail(429, 'please wait a moment, then send it again', CHAT_CORS);
      }
      if (!(await allowed(req, 'chat'))) return fail(429, TOO_MANY, CHAT_CORS);
      const at = now().toISOString();
      let chat: string;
      let secret: string | undefined;
      if (typeof body.chat === 'string') {
        chat = body.chat;
        const known = store.getChat(chat);
        if (
          known === null ||
          typeof body.secret !== 'string' ||
          !safeEqual(await sha256Hex(body.secret), known.secretHash)
        ) {
          return fail(404, 'This chat has ended. Please start a new one.', CHAT_CORS);
        }
        if (known.messages >= MAX_CHAT_MESSAGES) {
          return fail(429, 'This chat is full. Please email us instead.', CHAT_CORS);
        }
      } else {
        chat = randomToken(18);
        secret = randomToken();
        if (!store.createChat(chat, await sha256Hex(secret), at)) {
          return fail(503, 'Chat is busy. Please try again later.', CHAT_CORS);
        }
      }
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          chat,
          text,
          email: short(body.email, 320),
          name: short(body.name, 100),
          page: short(body.page, 500),
          // The app encrypts files for this visitor with it; the relay keeps only its hash.
          secret: secret ?? body.secret,
          ...(solved ? { solved } : {}),
          ...(body.person === true ? { person: true } : {}),
        }),
      );
      if (!store.push('chat', JSON.stringify(sealed), at)) {
        return fail(503, 'Chat is busy. Please try again later.', CHAT_CORS);
      }
      store.touchChat(chat, at);
      return json(202, secret === undefined ? { chat } : { chat, secret }, CHAT_CORS);
    },
  },
  {
    // The business's replies, for the visitor's browser (it proves who it is with the secret).
    method: 'GET',
    pattern: /^\/chat\/([A-Za-z0-9_-]{1,64})$/,
    run: async ({ request, store }, _config, chat) => {
      const known = store.getChat(chat);
      const secret = request.headers.get('x-chat-secret');
      if (
        known === null ||
        secret === null ||
        !safeEqual(await sha256Hex(secret), known.secretHash)
      ) {
        return fail(404, 'This chat has ended', CHAT_CORS);
      }
      const after = Math.max(
        0,
        Number.parseInt(new URL(request.url).searchParams.get('after') ?? '0', 10) || 0,
      );
      return json(200, { replies: store.replies(chat, after) }, CHAT_CORS);
    },
  },
  {
    // A picture or PDF from the visitor: checked by its contents, sealed to the app, and
    // forgotten once the app has collected it.
    method: 'POST',
    pattern: /^\/chat\/([A-Za-z0-9_-]{1,64})\/file$/,
    run: async (req, config, chat) => {
      const { request, store, now } = req;
      const known = store.getChat(chat);
      const secret = request.headers.get('x-chat-secret');
      if (
        known === null ||
        secret === null ||
        !safeEqual(await sha256Hex(secret), known.secretHash)
      ) {
        return fail(404, 'This chat has ended. Please start a new one.', CHAT_CORS);
      }
      if (known.messages >= MAX_CHAT_MESSAGES) {
        return fail(429, 'This chat is full. Please email us instead.', CHAT_CORS);
      }
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_CHAT_FILE_BYTES) {
        return fail(413, 'The file is larger than 5 MB', CHAT_CORS);
      }
      if (fileKind(bytes) === null) {
        return fail(
          415,
          'Only pictures (JPG, PNG, GIF, WebP) and PDF files can be sent',
          CHAT_CORS,
        );
      }
      if (!(await allowed(req, 'file'))) return fail(429, TOO_MANY, CHAT_CORS);
      const name = fileName(request.headers.get('x-file-name')) ?? 'file';
      const at = now().toISOString();
      const id = randomToken(18);
      const inside = JSON.stringify({ name, data: toBase64(bytes) });
      const box = new TextEncoder().encode(
        JSON.stringify(await seal(config.publicKey, inside)),
      ).buffer;
      const note = {
        chat,
        text: `Sent a file: ${name}`,
        secret,
        file: { id, name, size: bytes.length },
      };
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({ ...note, email: null, name: null, page: null }),
      );
      if (!store.addChatFile(id, chat, box)) {
        return fail(503, 'Too many files are waiting. Please try again later.', CHAT_CORS);
      }
      if (!store.push('chat', JSON.stringify(sealed), at)) {
        store.dropChatFile(id);
        return fail(503, 'Chat is busy. Please try again later.', CHAT_CORS);
      }
      store.touchChat(chat, at);
      return json(202, { ok: true }, CHAT_CORS);
    },
  },
  {
    // A file from the business. It is encrypted with the visitor's secret, so the relay can
    // read it only while handing it over.
    method: 'GET',
    pattern: /^\/chat\/([A-Za-z0-9_-]{1,64})\/file\/([A-Za-z0-9_-]{1,64})$/,
    run: async ({ request, store, path }, _config, chat) => {
      const known = store.getChat(chat);
      const secret = request.headers.get('x-chat-secret');
      const kept = store.chatFile(path.slice(path.lastIndexOf('/') + 1));
      const file =
        known !== null &&
        secret !== null &&
        kept?.chatId === chat &&
        safeEqual(await sha256Hex(secret), known.secretHash)
          ? await openFile(secret, kept.bytes)
          : null;
      if (file === null) return fail(404, 'This file is no longer here', CHAT_CORS);
      return new Response(file.bytes, {
        status: 200,
        headers: { ...BASE_HEADERS, ...CHAT_CORS, ...downloadHeaders(file.name) },
      });
    },
  },
  {
    // A number clicked in a survey email. Nothing is saved until Send is pressed, because
    // email scanners open every link.
    method: 'GET',
    pattern: /^\/r\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'survey') return page(400, 'Link not valid', BAD_SURVEY);
      const s = Number.parseInt(new URL(request.url).searchParams.get('s') ?? '', 10);
      return surveyPage(p.survey, Number.isInteger(s) ? s : null, config.businessName);
    },
  },
  {
    method: 'POST',
    pattern: /^\/r\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'survey') return page(400, 'Link not valid', BAD_SURVEY);
      const raw = await readLimited(request, 8 * 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const scale = SCALES[p.survey];
      // A missing score must not count as 0 (a valid NPS answer).
      const score = /^\d{1,2}$/.test(fields?.s ?? '') ? Number(fields?.s) : Number.NaN;
      if (fields === null || !Number.isInteger(score) || score < scale.min || score > scale.max) {
        return surveyPage(p.survey, null, config.businessName);
      }
      const comment = fields.comment?.trim().slice(0, 2000) ?? '';
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({ token, score, comment: comment === '' ? null : comment }),
      );
      if (!store.push('survey', JSON.stringify(sealed), now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      return page(
        200,
        'Thank you',
        `<h1>Thank you!</h1><p>Your answer helps ${escapeHtml(config.businessName)} do better.</p>`,
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/book\/([a-z0-9-]{1,60})$/,
    run: async ({ request, store, now }, config, slug) => {
      const shown = await shownAt(config, now());
      const found = store.bookingPage(slug);
      if (found === null) {
        return page(404, 'Not found', '<h1>This booking page isn’t here</h1>');
      }
      const { origin, pathname } = new URL(request.headers.get('x-sam-relay-url') ?? request.url);
      const door = store.ai.open();
      const facts = door?.can.facts === true ? (door.facts?.jsonLd ?? null) : null;
      const data = bookingData(found.page, config.businessName, origin + pathname, facts);
      return bookingPage(
        200,
        found.page,
        found.timeZone,
        config.businessName,
        shown,
        '',
        {},
        data,
        hostIn(found.page, request.url),
        addedIn(found.page, request.url),
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/book\/([a-z0-9-]{1,60})$/,
    run: async (req, config, slug) => {
      const { request, store, now } = req;
      const shown = await shownAt(config, now());
      const found = store.bookingPage(slug);
      if (found === null) {
        return page(404, 'Not found', '<h1>This booking page isn’t here</h1>');
      }
      const who = hostIn(found.page, request.url);
      const added = addedIn(found.page, request.url);
      const raw = await readLimited(request, 64 * 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const took = fields?._at === undefined ? null : await tookSince(config, fields._at, now());
      // The clock keeps running from the first time the page was shown.
      const since = took === null || took === 0 ? shown : (fields?._at ?? shown);
      const again = (notice: string) =>
        bookingPage(
          400,
          found.page,
          found.timeZone,
          config.businessName,
          since,
          notice,
          fields ?? {},
          '',
          who,
          added,
        );
      const name = fields?.name?.trim() ?? '';
      const email = fields?.email?.trim() ?? '';
      const note = fields?.note?.trim().slice(0, 2000) ?? '';
      const slot = longEnough(timesOf(found.page.slots, who), added, who).find(
        (x) => x.start === fields?.start,
      );
      if (fields === null || name === '' || name.length > 200)
        return again('Please add your name.');
      if (email.length > 254 || !EMAIL.test(email))
        return again('Please check your email address.');
      if (fields.do === 'wait' && found.page.waiting !== undefined) {
        const day = fields.wait_day ?? '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
          return again('Please choose the day you would like.');
        }
        if (day < found.page.waiting) return again('Please choose a day to come.');
        if (!(await allowed(req, 'booking'))) return again(TOO_MANY);
        const part = ['morning', 'afternoon'].includes(fields.wait_part ?? '')
          ? fields.wait_part
          : 'any';
        const asked = await seal(
          config.publicKey,
          JSON.stringify({ slug, name, email, wait: { day, part } }),
        );
        if (!store.push('booking', JSON.stringify(asked), now().toISOString())) {
          return page(503, 'Try again', '<h1>Please try again later</h1>');
        }
        return page(
          200,
          'You’re on the list',
          `<h1>You’re on the list</h1><p>When a time comes free that day, we book it for you and email ${escapeHtml(email)}. ${escapeHtml(config.businessName)}</p>`,
        );
      }
      const said = answersOf(found.page, fields);
      if ('missing' in said) return again(`Please answer: ${said.missing}`);
      if (slot === undefined) return again('That time was just taken. Please pick another.');
      if (took !== null && took < TOO_FAST_MS) {
        return again('That was very quick. Please check your details and press Book again.');
      }
      if (!(await allowed(req, 'booking'))) return again(TOO_MANY);
      const pay = found.page.pay;
      const ref = randomToken(18);
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          slug,
          start: slot.start,
          name,
          email,
          note,
          ...(pay === undefined ? {} : { payRef: ref }),
          ...(who === undefined ? {} : { host: who }),
          ...(added.length === 0 ? {} : { addOns: added.map((a) => a.name) }),
          ...(found.page.questions === undefined ? {} : { answers: said.answers }),
        }),
      );
      // Taken only now, after the last wait, so two people can't both get the time.
      if (!store.takeSlot(slug, slot.start, who, minutesOf(added))) {
        return again('That time was just taken. Please pick another.');
      }
      if (!store.push('booking', JSON.stringify(sealed), now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      if (pay !== undefined) {
        return page(
          200,
          'Pay to keep your time',
          `<h1>Pay to keep your time</h1><p>${escapeHtml(found.page.title)} with ${escapeHtml(config.businessName)}<br>` +
            `<strong>${escapeHtml(slot.day)}, ${escapeHtml(slot.time)}</strong> (${escapeHtml(found.timeZone)})</p>` +
            `<p>We keep it for you for 60 minutes. After you paid, we email the invitation to ${escapeHtml(email)}.</p>${payButton(pay, ref)}`,
        );
      }
      return page(
        200,
        'You’re booked',
        `<h1>You’re booked</h1><p>${escapeHtml(found.page.title)} with ${escapeHtml(config.businessName)}<br>` +
          `<strong>${escapeHtml(slot.day)}, ${escapeHtml(slot.time)}</strong> (${escapeHtml(found.timeZone)})</p>` +
          `<p>A calendar invitation is on its way to ${escapeHtml(email)}.</p>`,
      );
    },
  },
  {
    // The cancel link in a booking email. Like surveys, nothing happens until a button is
    // pressed, because email scanners open every link.
    method: 'GET',
    pattern: /^\/b\/([A-Za-z0-9_.-]+)$/,
    run: async ({ store }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'booking') return page(400, 'Link not valid', BAD_BOOKING);
      return changeBookingPage(200, store, config, p);
    },
  },
  {
    method: 'POST',
    pattern: /^\/b\/([A-Za-z0-9_.-]+)$/,
    run: async (req, config, token) => {
      const { request, store, now } = req;
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'booking') return page(400, 'Link not valid', BAD_BOOKING);
      const raw = await readLimited(request, 1024);
      const form = new URLSearchParams(raw ?? '');
      if (form.get('do') === 'move') {
        if (!(await allowed(req, 'booking'))) {
          return changeBookingPage(429, store, config, p, TOO_MANY);
        }
        const start = form.get('start') ?? '';
        const found = p.page === undefined ? null : store.bookingPage(p.page);
        const slot = timesOf(found?.page.slots ?? [], p.host).find((s) => s.start === start);
        if (
          found === null ||
          slot === undefined ||
          !store.takeSlot(found.page.slug, start, p.host)
        ) {
          const gone = 'That time was just taken. Please pick another.';
          return changeBookingPage(409, store, config, p, gone);
        }
        if (!store.push('booking', JSON.stringify({ move: token, start }), now().toISOString())) {
          return page(503, 'Try again', '<h1>Please try again later</h1>');
        }
        return page(
          200,
          'We got your new time',
          `<h1>We got your new time</h1><p><strong>${escapeHtml(slot.day)}, ${escapeHtml(slot.time)}</strong> (${escapeHtml(found.timeZone)})</p>` +
            `<p>You’ll get an updated calendar invitation by email. Until then your old time stands. ${escapeHtml(config.businessName)}</p>`,
        );
      }
      if (!store.push('booking', JSON.stringify({ cancel: token }), now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      return page(
        200,
        'Cancelled',
        `<h1>Your booking is cancelled</h1><p>You’ll get an email to confirm it. ${escapeHtml(config.businessName)}</p>`,
      );
    },
  },
  {
    // A business's own survey: someone's signed link, or the open link with the survey's id.
    method: 'GET',
    pattern: /^\/ask\/([A-Za-z0-9_.-]+)$/,
    run: async ({ store }, config, link) => {
      const survey = await surveyOf(store, config, link);
      return survey === null ? NO_SURVEY() : askPage(200, survey, config.businessName);
    },
  },
  {
    method: 'POST',
    pattern: /^\/ask\/([A-Za-z0-9_.-]+)$/,
    run: async (req, config, link) => {
      const { request, store, now } = req;
      const survey = await surveyOf(store, config, link);
      if (survey === null) return NO_SURVEY();
      const raw = await readLimited(request, MAX_FORM_BYTES);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      if (fields === null) return askPage(400, survey, config.businessName, 'Please try again.');
      const { answers, missing } = surveyAnswers(survey, fields);
      if (missing !== null) {
        const please = `Please answer “${missing}”.`;
        return askPage(400, survey, config.businessName, please, answers);
      }
      if (!(await allowed(req, 'form'))) {
        return askPage(429, survey, config.businessName, TOO_MANY, answers);
      }
      const who = link.includes('.') ? { token: link } : {};
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({ survey: survey.id, ...who, answers }),
      );
      if (!store.push('ask', JSON.stringify(sealed), now().toISOString())) {
        return askPage(503, survey, config.businessName, 'Please try again later.', answers);
      }
      return page(200, 'Thank you', `<h1>Thank you!</h1><p>${escapeHtml(survey.thankYou)}</p>`);
    },
  },
  {
    // Where Stripe sends a customer after they saved a card.
    method: 'GET',
    pattern: /^\/card\/saved$/,
    run: (_req, config) =>
      Promise.resolve(
        page(
          200,
          'Card saved',
          `<h1>Thank you, your card is saved</h1><p>Nothing was charged now. ${escapeHtml(config.businessName)} emails you each invoice before it is paid from your card. Every such email has a link to stop.</p>`,
        ),
      ),
  },
  {
    // The stop link in those emails. Nothing happens until the button is pressed.
    method: 'GET',
    pattern: /^\/card\/([A-Za-z0-9_.-]+)$/,
    run: async (_req, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      return p?.kind === 'card'
        ? page(
            200,
            'Stop automatic payments',
            `<h1>Stop automatic card payments?</h1><p>${escapeHtml(config.businessName)} will no longer charge your saved card. Invoices that are still open stay open, to be paid another way.</p>` +
              '<form method="post"><button type="submit">Yes, stop them</button></form>',
          )
        : page(400, 'Link not valid', BAD_CARD);
    },
  },
  {
    method: 'POST',
    pattern: /^\/card\/([A-Za-z0-9_.-]+)$/,
    run: async ({ store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'card') return page(400, 'Link not valid', BAD_CARD);
      if (!store.push('card', token, now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      return page(
        200,
        'Stopped',
        `<h1>We got it</h1><p>${escapeHtml(config.businessName)} stops charging your card as soon as this message reaches them, usually within a few minutes. A payment that is due today may already be on its way.</p>`,
      );
    },
  },
  {
    // The accept link in a quote email: the customer types their name and accepts or
    // declines. Like surveys, nothing happens until a button is pressed.
    method: 'GET',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'quote') return page(400, 'Link not valid', BAD_QUOTE);
      const q = await quoteChoices(store, token, now());
      const preview = new URL(request.url).searchParams.has('preview');
      return quotePage(200, q?.label ?? p.label, config.businessName, '', {
        ...(q === null ? {} : { choices: choicesHtml(q, pickedIds(q, null)) }),
        ...(preview ? { preview } : { seen: `${token}/seen` }),
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)\/seen$/,
    run: async ({ store, now }, config, token) => {
      if ((await verifyToken(config.trackingKey, token))?.kind === 'quote') {
        store.push('quote_open', token, now().toISOString());
      }
      return new Response(PIXEL, {
        status: 200,
        headers: { ...BASE_HEADERS, 'Content-Type': 'image/gif' },
      });
    },
  },
  {
    method: 'POST',
    pattern: /^\/q\/([A-Za-z0-9_.-]+)$/,
    run: async ({ request, store, now }, config, token) => {
      const p = await verifyToken(config.trackingKey, token);
      if (p?.kind !== 'quote') return page(400, 'Link not valid', BAD_QUOTE);
      const raw = await readLimited(request, 8 * 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const name = fields?.name?.trim().slice(0, 200) ?? '';
      const note = fields?.note?.trim().slice(0, 2000) ?? '';
      const q = await quoteChoices(store, token, now());
      const picks = q === null ? [] : pickedIds(q, fields);
      const again = (status: number, notice: string) =>
        quotePage(status, q?.label ?? p.label, config.businessName, notice, {
          name,
          note,
          ...(q === null ? {} : { choices: choicesHtml(q, picks) }),
        });
      if (q !== null && fields?.decision === 'update') return again(200, '');
      const decision =
        fields?.decision === 'accept'
          ? 'accepted'
          : fields?.decision === 'decline'
            ? 'declined'
            : null;
      if (name === '' || decision === null) {
        return again(400, 'Please type your name, then choose.');
      }
      const totalCents = q === null ? 0 : pickedCents(q, picks);
      // Nobody agrees to a total they haven't seen.
      if (q !== null && decision === 'accepted' && fields?.shown !== String(totalCents)) {
        return again(200, 'The total has changed with your choices. Check it, then accept again.');
      }
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          token,
          decision,
          name,
          note: note === '' ? null : note,
          ...(q === null || decision !== 'accepted' ? {} : { picks, totalCents }),
        }),
      );
      if (!store.push('quote', JSON.stringify(sealed), now().toISOString())) {
        return page(503, 'Try again', '<h1>Please try again later</h1>');
      }
      return page(
        200,
        'Thank you',
        decision === 'accepted'
          ? `<h1>Thank you, ${escapeHtml(name)}</h1><p>${escapeHtml(config.businessName)} has your acceptance and will be in touch.</p>`
          : `<h1>Thanks for letting us know</h1><p>${escapeHtml(config.businessName)} will see that you declined.</p>`,
      );
    },
  },
  {
    // The link in a "please sign" email. Nothing happens until a button is pressed.
    method: 'GET',
    pattern: /^\/sign\/([A-Za-z0-9_-]{20,100})$/,
    run: async ({ store, now }, config, token) => {
      const s = await openSigning(store, token, now());
      if (s === null) return page(404, 'Link not valid', SIGN_GONE);
      const nonce = randomToken(16);
      return page(
        200,
        'Read and sign',
        finishedHtml(s) ?? signHtml(s, { business: config.businessName, token, nonce }),
        `script-src 'nonce-${nonce}'; `,
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/sign\/([A-Za-z0-9_-]{20,100})\/document$/,
    run: async ({ store, now }, _config, token) => {
      const s = await openSigning(store, token, now());
      const bytes = s === null || finishedHtml(s) !== null ? null : signDocument(s.view);
      if (s === null || bytes === null) return page(404, 'Link not valid', SIGN_GONE);
      return new Response(bytes, {
        headers: {
          ...BASE_HEADERS,
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${s.view.fileName.replace(/[^\w .-]/g, '_')}"`,
        },
      });
    },
  },
  {
    method: 'POST',
    pattern: /^\/sign\/([A-Za-z0-9_-]{20,100})$/,
    run: async ({ request, store, now }, config, token) => {
      const s = await openSigning(store, token, now());
      if (s === null) return page(404, 'Link not valid', SIGN_GONE);
      const over = finishedHtml(s);
      if (over !== null) return page(200, 'Read and sign', over);
      const raw = await readLimited(request, 32 * 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const name = fields?.name?.trim().slice(0, 200) ?? '';
      const drawn = fields?.drawn ?? '';
      const note = fields?.note?.trim().slice(0, 2000) ?? '';
      const again = (status: number, notice: string) => {
        const nonce = randomToken(16);
        const shown = { business: config.businessName, token, nonce, notice, name, drawn, note };
        return page(status, 'Read and sign', signHtml(s, shown), `script-src 'nonce-${nonce}'; `);
      };
      const ip = request.headers.get('cf-connecting-ip');
      if (!(await store.allowVisitor(ip, 'sign', now()))) {
        return again(429, 'That was too often. Please try again in an hour.');
      }
      const send = async (body: Record<string, unknown>) =>
        store.push(
          'sign',
          JSON.stringify(await seal(config.publicKey, JSON.stringify({ token, ...body }))),
          now().toISOString(),
        );
      const full = 'Please try again later.';
      if (fields?.do === 'code') {
        return (await send({ action: 'code' }))
          ? again(
              200,
              `A code is on its way to ${s.view.email}. Leave this page open, and type the code below when it arrives.`,
            )
          : again(503, full);
      }
      if (fields?.do === 'decline') {
        if (!(await send({ action: 'decline', note: note === '' ? null : note }))) {
          return again(503, full);
        }
        store.signingDone(s.entry.id, 'declined');
        return page(
          200,
          'Thank you',
          `<h1>Thanks for letting us know</h1><p>${escapeHtml(config.businessName)} will see that you declined to sign.</p>`,
        );
      }
      const code = (fields?.code ?? '').replace(/\s/g, '');
      if (fields?.do !== 'sign' || name === '' || fields.agreed !== 'yes' || code === '') {
        return again(400, 'Type the code and your name, and tick the box, before you sign.');
      }
      if (!(await codeFits(s, token, code, now()))) {
        store.wrongCode(s.entry.id);
        return again(
          400,
          s.view.code === null ||
            s.entry.tries + 1 >= MAX_CODE_TRIES ||
            s.view.code.until <= now().toISOString()
            ? 'That code doesn’t work any more. Press “Email me a code” to get a new one.'
            : 'That is not the code from the newest email. Please check it.',
        );
      }
      const sent = await send({
        action: 'sign',
        name,
        drawn: drawn === '' ? null : drawn,
        code,
        agreed: true,
        sha256: s.view.sha256,
        ip,
        browser: request.headers.get('user-agent')?.slice(0, 500) ?? null,
      });
      if (!sent) return again(503, full);
      store.signingDone(s.entry.id, 'signed');
      return page(
        200,
        'Thank you',
        `<h1>Thank you, ${escapeHtml(name)}</h1><p>You signed ${escapeHtml(s.view.label)}. ${escapeHtml(config.businessName)} emails you a copy with the certificate of your signature.</p>`,
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/p\/([a-z0-9-]{1,80})$/,
    run: async ({ request, store, now }, config, slug) => {
      const opened = await shownAt(config, now());
      const p = store.landingPage(slug);
      if (p === null) return page(404, 'Not found', '<h1>This page isn’t here</h1>');
      const params = new URL(request.url).searchParams;
      const utm: Record<string, string> = {};
      for (const k of UTM_KEYS) {
        const v = params.get(`utm_${k}`)?.trim().slice(0, 100) ?? '';
        if (v !== '') utm[k] = v;
      }
      const gclid = /^[\w-]{10,200}$/.exec(params.get('gclid') ?? '')?.[0] ?? '';
      const picked = p.test === undefined ? null : pickVersion(request, slug, p.test.id);
      // Counted like opens: if the inbox is nearly full, the page still shows.
      store.push(
        'view',
        JSON.stringify({
          slug,
          source: utm.source ?? null,
          medium: utm.medium ?? null,
          campaign: utm.campaign ?? null,
          ...(p.test === undefined || picked === null
            ? {}
            : { test: p.test.id, version: picked.version }),
        }),
        now().toISOString(),
      );
      const shown =
        p.test !== undefined && picked?.version === 'b'
          ? { ...p, title: p.test.title, html: p.test.html }
          : p;
      return landingPage(shown, utm, picked?.cookie ?? null, opened, gclid);
    },
  },
  {
    method: 'GET',
    pattern: /^\/portal\/([A-Za-z0-9_-]{43})$/,
    run: async ({ store, now }, _config, token) => {
      const found = await openPortalFor(store, token, now());
      if (found === null) return portalPage(404, 'Link expired', PORTAL_GONE);
      const { view } = found;
      const title =
        view.kind === 'plan'
          ? `Your plan with ${view.businessName}`
          : `Your requests with ${view.businessName}`;
      return portalPage(200, title, portalHtml(token, view));
    },
  },
  {
    method: 'GET',
    pattern: /^\/check()$/,
    run: () => Promise.resolve(portalPage(200, CHECK_TITLE, checkHtml('check', null, false))),
  },
  {
    method: 'GET',
    pattern: /^\/check\/([A-Za-z0-9-]{1,40})$/,
    run: (req, _config, code) => checkPage(req, code, '../check'),
  },
  {
    method: 'POST',
    pattern: /^\/check()$/,
    run: async (req) => {
      const raw = await readLimited(req.request, 2000);
      const type = req.request.headers.get('content-type') ?? '';
      const fields = raw === null ? null : parseFormFields(type, raw);
      return checkPage(req, fields?.code ?? '', 'check');
    },
  },
  {
    method: 'GET',
    pattern: /^\/withdraw()$/,
    run: ({ request, store }) => {
      const info = withdrawInfo(store);
      const reference = new URL(request.url).searchParams.get('ref')?.slice(0, 300) ?? '';
      return Promise.resolve(
        info === null
          ? portalPage(404, WITHDRAW_TITLE, WITHDRAW_OFF)
          : portalPage(200, WITHDRAW_TITLE, withdrawForm(info, { reference }, null)),
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/withdraw()$/,
    run: async (req, config) => {
      const info = withdrawInfo(req.store);
      if (info === null) return portalPage(404, WITHDRAW_TITLE, WITHDRAW_OFF);
      const raw = await readLimited(req.request, 8000);
      const type = req.request.headers.get('content-type') ?? '';
      const fields = (raw === null ? null : parseFormFields(type, raw)) ?? {};
      const w = readWithdrawal(fields);
      if ('problem' in w) {
        return portalPage(400, WITHDRAW_TITLE, withdrawForm(info, fields, w.problem));
      }
      if (fields.step !== 'confirm') {
        return portalPage(200, WITHDRAW_TITLE, withdrawConfirm(info, w));
      }
      const at = req.now().toISOString();
      const sealed = await seal(config.publicKey, JSON.stringify(w));
      if (
        !(await allowed(req, 'withdraw')) ||
        !req.store.push('withdraw', JSON.stringify(sealed), at)
      ) {
        return portalPage(503, WITHDRAW_TITLE, withdrawTrouble(info));
      }
      return portalPage(200, WITHDRAW_TITLE, withdrawReceipt(info, w, minute(at)));
    },
  },
  {
    method: 'GET',
    pattern: /^\/pay\/([A-Za-z0-9_-]{43})$/,
    run: async ({ store, now }, _config, token) => {
      const page = await sealedPage<InvoicePayPage>(store, token, PAY_INFO, now());
      return page === null
        ? portalPage(404, 'Link expired', PORTAL_GONE)
        : portalPage(200, `Invoice ${page.label}`, payHtml(page));
    },
  },
  {
    // A quote or invoice, or a file: only ever one that stands in this link's own page.
    method: 'GET',
    pattern: /^\/portal\/([A-Za-z0-9_-]{43}\/(?:doc|file)\/[A-Za-z0-9_-]{1,64})$/,
    run: async ({ store, now }, _config, param) => {
      const [token = '', what, id = ''] = param.split('/');
      const found = await openPortalFor(store, token, now());
      if (found === null) return portalPage(404, 'Link expired', PORTAL_GONE);
      const back = `<p><a href="../../${escapeHtml(token)}">Back to your page</a></p>`;
      const gone = portalPage(404, 'Not here', `<h1>This is not here</h1>${back}`);
      if (what === 'doc') {
        const doc = documentHtml(token, found.view, id);
        return doc === null ? gone : portalPage(200, doc.title, doc.html);
      }
      const f = found.view.files?.find((x) => x.id === id);
      if (f === undefined) return gone;
      const bytes = store.portalFile(await sha256Hex(f.token), now());
      const file = bytes === null ? null : await openFile(f.token, bytes);
      if (file === null) {
        return portalPage(
          503,
          'Not ready yet',
          `<h1>This file is not ready yet</h1><p>Please try again in a few minutes.</p>${back}`,
        );
      }
      return new Response(file.bytes, {
        headers: { ...BASE_HEADERS, ...downloadHeaders(file.name) },
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/job\/([A-Za-z0-9_-]{32})$/,
    run: async ({ store, now }, _config, token) => {
      const view = await helperView(store, token, now());
      return view === null
        ? page(404, 'Link expired', HELPER_GONE)
        : page(200, view.title, helperHtml(view));
    },
  },
  {
    method: 'POST',
    pattern: /^\/job\/([A-Za-z0-9_-]{32})$/,
    run: async (req, config, token) => {
      const { request, store, now } = req;
      const view = await helperView(store, token, now());
      if (view === null) return page(404, 'Link expired', HELPER_GONE);
      const again = (status: number, notice: string) =>
        page(status, view.title, helperHtml(view, notice));
      if (!(await allowed(req, 'file'))) return again(429, TOO_MANY);
      const type = request.headers.get('content-type') ?? '';
      let fields: Record<string, string>;
      let files: UploadedFile[] = [];
      if (type.includes('multipart/form-data')) {
        const got = await readUploadForm(request, HELPER_PHOTOS);
        if ('status' in got) return again(got.status, got.message);
        fields = Object.fromEntries(got.entries);
        files = got.files;
      } else {
        fields = parseFormFields(type, (await readLimited(request, 32 * 1024)) ?? '') ?? {};
      }
      const wanted = view.status === 'asked' ? ['accept', 'decline'] : ['finish'];
      if (!wanted.includes(fields.do ?? '')) return again(400, 'Please choose a button');
      if (files.some((f) => !/\.(jpe?g|png|webp|gif)$/i.test(f.name))) {
        return again(415, 'Only photos can be sent here (JPG, PNG, WebP or GIF).');
      }
      const kept = files.map((f) => ({ ...f, id: randomToken(18) }));
      const boxes: ArrayBuffer[] = [];
      for (const f of kept) {
        const inside = JSON.stringify({ name: f.name, data: toBase64(f.bytes) });
        const box = JSON.stringify(await seal(config.publicKey, inside));
        boxes.push(new TextEncoder().encode(box).buffer);
      }
      const sealed = await seal(
        config.publicKey,
        JSON.stringify({
          token,
          do: fields.do,
          note: (fields.note ?? '').trim().slice(0, 5000),
          checks: helperChecks(view, fields),
          files: kept.map(({ key, id, name, bytes }) => ({ key, id, name, size: bytes.length })),
        }),
      );
      const saved =
        kept.every((f, i) => store.addPortalUpload(f.id, boxes[i] ?? new ArrayBuffer(0), now())) &&
        store.push('helper', JSON.stringify(sealed), now().toISOString());
      if (!saved) {
        for (const f of kept) store.dropPortalUpload(f.id);
        return again(503, 'That did not get through. Please try again later.');
      }
      const says = {
        accept: ['Thank you!', 'We know you will do it. In a few minutes this same link shows the button to press when it is done.'],
        decline: ['Thank you for telling us', 'We will ask someone else.'],
        finish: ['Thank you, well done!', 'We got it. We take care of what you get for it.'],
      }[fields.do as 'accept' | 'decline' | 'finish']; // prettier-ignore
      return page(200, says[0] ?? '', `<h1>${says[0] ?? ''}</h1><p>${says[1] ?? ''}</p>`);
    },
  },
  {
    method: 'POST',
    pattern: /^\/portal\/([A-Za-z0-9_-]{43})\/file$/,
    run: async (req, config, token) => {
      const { request, store, now } = req;
      const found = await openPortalFor(store, token, now());
      if (found === null) return portalPage(404, 'Link expired', PORTAL_GONE);
      const back = `<p><a href="../${escapeHtml(token)}">Back to your page</a></p>`;
      const say = (status: number, title: string, text = '') =>
        portalPage(status, title, `<h1>${title}</h1>${text === '' ? '' : `<p>${text}</p>`}${back}`);
      if (found.view.kind === 'plan') return say(403, 'Files can’t be sent here');
      if (!(await allowed(req, 'file'))) return say(429, 'Please wait a little', TOO_MANY);
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- the way to read an upload on Cloudflare
      const form = await request.formData().catch(() => null);
      const file = form?.get('file');
      if (file === null || file === undefined || typeof file === 'string' || file.size === 0) {
        return say(400, 'Please choose a file');
      }
      if (file.size > MAX_CHAT_FILE_BYTES) return say(413, 'The file is larger than 5 MB');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (fileKind(bytes) === null) {
        return say(415, 'Only pictures and PDF files can be sent', 'JPG, PNG, GIF, WebP or PDF.');
      }
      const about = form?.get('ticket');
      const ticket = found.view.tickets.find((t) => String(t.number) === about)?.number ?? null;
      const id = randomToken(18);
      const name = file.name.trim().slice(0, 200) || 'file';
      const inside = JSON.stringify({ name, data: toBase64(bytes) });
      const box = JSON.stringify(await seal(config.publicKey, inside));
      const note = { token, action: 'file', ticket, file: { id, name, size: bytes.length } };
      const sealed = await seal(config.publicKey, JSON.stringify(note));
      if (!store.addPortalUpload(id, new TextEncoder().encode(box).buffer, now())) {
        return say(503, 'Please try again later', 'Too many files are waiting.');
      }
      if (!store.push('portal', JSON.stringify(sealed), now().toISOString())) {
        store.dropPortalUpload(id);
        return say(503, 'Please try again later');
      }
      return say(
        200,
        'Thank you, we got your file',
        'It will show on your page within a few minutes.',
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/portal\/([A-Za-z0-9_-]{43}\/(?:reply|new|step))$/,
    run: async ({ request, store, now }, config, param) => {
      const [token = '', action = ''] = param.split('/');
      const found = await openPortalFor(store, token, now());
      if (found === null) return portalPage(404, 'Link expired', PORTAL_GONE);
      const raw = await readLimited(request, 16 * 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const text = fields?.text?.trim().slice(0, 5000) ?? '';
      const { view } = found;
      const step = view.plans?.flatMap((p) => p.steps).find((x) => x.id === fields?.step);
      const done = fields?.done === 'yes';
      const subject = fields?.subject?.trim().slice(0, 300) ?? '';
      const ticket = Number.parseInt(fields?.ticket ?? '', 10);
      const back = `<p><a href="../${escapeHtml(token)}">Back to your page</a></p>`;
      // Only what stands on this very page can be answered; the app checks it again.
      const ok =
        action === 'step'
          ? step?.who === 'buyer'
          : view.kind !== 'plan' &&
            text !== '' &&
            (action === 'new' ? subject !== '' : view.tickets.some((t) => t.number === ticket));
      if (!ok)
        return portalPage(400, 'Missing details', `<h1>Please fill in every box</h1>${back}`);
      const sealed = await seal(
        config.publicKey,
        JSON.stringify(
          action === 'step'
            ? { token, action, step: step?.id, done }
            : action === 'new'
              ? { token, action, subject, text }
              : { token, action, ticket, text },
        ),
      );
      if (!store.push('portal', JSON.stringify(sealed), now().toISOString())) {
        return portalPage(503, 'Try again', `<h1>Please try again later</h1>${back}`);
      }
      return portalPage(
        200,
        'Thank you',
        `<h1>Thank you, we got ${action === 'step' ? 'that' : 'your message'}</h1><p>It will show on your page within a few minutes.</p>${back}`,
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/status$/,
    run: ({ store }) => {
      const p = store.statusPage();
      return Promise.resolve(
        p === null
          ? helpPage(404, 'Not found', '<h1>There is nothing here yet</h1>')
          : helpPage(200, p.title, statusHtml(p)),
      );
    },
  },
  {
    // Shows a button first: email scanners and link previews open every link.
    method: 'GET',
    pattern: /^\/d\/([A-Za-z0-9_-]{43})$/,
    run: async ({ store, now }, config, token) =>
      (await liveDocument(store, token, now())) === null
        ? page(404, 'Link not valid', DOCUMENT_GONE)
        : page(
            200,
            'A document for you',
            `<h1>A document for you</h1><p>${escapeHtml(config.businessName)} shared a document with you. ` +
              `They can see when it is opened.</p>` +
              `<form method="post"><button type="submit">Open the document</button></form>`,
          ),
  },
  {
    method: 'POST',
    pattern: /^\/d\/([A-Za-z0-9_-]{43})$/,
    run: async ({ store, now }, _config, token) => {
      const id = await liveDocument(store, token, now());
      const file = id === null ? null : await openFile(token, store.documentBytes(id));
      if (file === null) return page(404, 'Link not valid', DOCUMENT_GONE);
      store.push('document', JSON.stringify({ id }), now().toISOString());
      // Always a download, never shown as a page, so an HTML file can't run here.
      return new Response(file.bytes, {
        status: 200,
        headers: {
          ...BASE_HEADERS,
          ...downloadHeaders(file.name),
        },
      });
    },
  },
  {
    // A picture in a text: the text provider fetches it from here. Only ever a picture, by its
    // contents, so nothing else can be shown as a page.
    method: 'GET',
    pattern: /^\/m\/([A-Za-z0-9_-]{43})$/,
    run: async ({ store, now }, _config, token) => {
      const id = await liveDocument(store, token, now());
      const file = id === null ? null : await openFile(token, store.documentBytes(id));
      const type = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif' }[
        String(file === null ? null : fileKind(file.bytes))
      ];
      if (file === null || type === undefined) return fail(404, 'Not found');
      return new Response(file.bytes, {
        status: 200,
        headers: { ...BASE_HEADERS, 'Content-Type': type },
      });
    },
  },
  {
    method: 'GET',
    pattern: /^\/help$/,
    run: ({ request, store }) => {
      const title = store.helpTitle();
      if (title === null) return Promise.resolve(fail(404, 'Not found'));
      const q = new URL(request.url).searchParams.get('q')?.slice(0, 200) ?? '';
      const main = store.choice('help_language') ?? 'en';
      const offered = store.helpLanguages();
      const lang = pickLanguage(request, offered, main);
      const all = store.helpArticlesIn(lang);
      const link = (a: HelpArticle) =>
        `<li><a href="help/${escapeHtml(a.slug)}${offered.length === 0 ? '' : `?lang=${lang}`}">${escapeHtml(a.title)}</a></li>`;
      let body: string;
      if (q.trim() !== '') {
        const found = searchHelp(all, q);
        body =
          `<h2>Results for “${escapeHtml(q)}”</h2>` +
          (found.length === 0
            ? '<p>Nothing found. Try other words, or contact us.</p>'
            : `<ul class="k">${found.map(link).join('')}</ul>`);
      } else {
        const groups = new Map<string, HelpArticle[]>();
        for (const a of all) {
          const key = a.category ?? 'General';
          groups.set(key, [...(groups.get(key) ?? []), a]);
        }
        body = [...groups.entries()]
          .map(
            ([cat, list]) =>
              `<h2>${escapeHtml(cat)}</h2><ul class="k">${list.map(link).join('')}</ul>`,
          )
          .join('');
      }
      return Promise.resolve(
        helpPage(
          200,
          title,
          `<h1>${escapeHtml(title)}</h1><form method="get" action="help" role="search">` +
            `<input type="search" name="q" value="${escapeHtml(q)}" placeholder="Search for answers" aria-label="Search">` +
            (offered.length === 0 ? '' : `<input type="hidden" name="lang" value="${lang}">`) +
            ` <button type="submit">Search</button></form>` +
            `${languageLinks(lang, [main, ...offered], 'help')}${body}`,
          lang,
        ),
      );
    },
  },
  {
    method: 'GET',
    pattern: /^\/help\/([a-z0-9-]{1,100})$/,
    run: ({ request, store }, _config, slug) => {
      const title = store.helpTitle();
      const main = store.choice('help_language') ?? 'en';
      const versions = store.helpVersions(slug);
      const lang = pickLanguage(
        request,
        versions.map((v) => v.language),
        main,
      );
      const version = versions.find((v) => v.language === lang);
      const article = store.helpArticles().find((x) => x.slug === slug);
      const a = article === undefined ? undefined : { ...article, ...version };
      const back = versions.length === 0 ? '../help' : `../help?lang=${lang}`;
      if (title === null || a === undefined) {
        return Promise.resolve(
          helpPage(
            404,
            'Not found',
            '<h1>This article isn’t here</h1><p><a href="../help">See all articles</a></p>',
          ),
        );
      }
      return Promise.resolve(
        helpPage(
          200,
          a.title,
          `<p class="m"><a href="${back}">${escapeHtml(title)}</a>${a.category === null ? '' : ` › ${escapeHtml(a.category)}`}</p>` +
            languageLinks(lang, [main, ...versions.map((v) => v.language)], slug) +
            (version?.old === true
              ? `<p class="m" lang="en">This translation may be older than the <a href="${escapeHtml(slug)}?lang=${main}">original article</a>.</p>`
              : '') +
            `<h1>${escapeHtml(a.title)}</h1>${a.html}` +
            `<form method="post" action="${escapeHtml(slug)}/vote"><p>Was this helpful? ` +
            `<button name="helpful" value="yes">Yes</button><button name="helpful" value="no">No</button></p></form>`,
          lang,
        ),
      );
    },
  },
  {
    method: 'POST',
    pattern: /^\/help\/([a-z0-9-]{1,100})\/vote$/,
    run: async ({ request, store, now }, _config, slug) => {
      const raw = await readLimited(request, 1024);
      const fields =
        raw === null ? null : parseFormFields(request.headers.get('content-type') ?? '', raw);
      const helpful = fields?.helpful;
      if (
        (helpful === 'yes' || helpful === 'no') &&
        store.helpArticles().some((a) => a.slug === slug)
      ) {
        store.push('kb', JSON.stringify({ slug, helpful: helpful === 'yes' }), now().toISOString());
      }
      return helpPage(
        200,
        'Thank you',
        `<h1>Thanks for letting us know</h1><p><a href="../../help">Back to all articles</a></p>`,
      );
    },
  },
];

const isTest = (v: unknown): boolean => {
  const t = v as Record<string, unknown> | null;
  return (
    /^[0-9A-Z]{26}$/.test(String(t?.id)) &&
    typeof t?.title === 'string' &&
    t.title.trim() !== '' &&
    t.title.length <= 200 &&
    typeof t.html === 'string' &&
    t.html.length <= 500_000
  );
};

/** Whether the request carries the pull key that only the client's app has. */
export async function isOwner(request: Request, config: SiteConfig | null): Promise<boolean> {
  const auth = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  return (
    auth !== undefined && config !== null && safeEqual(await sha256Hex(auth), config.pullKeyHash)
  );
}

async function ownerRoute(
  { request, path, store, now }: SiteRequest,
  config: SiteConfig,
): Promise<Response> {
  if (!(await isOwner(request, config))) return fail(401, 'Unknown site or wrong key');
  if (request.method === 'GET' && path === '/inbox') {
    store.forgetVisitors(now());
    const url = new URL(request.url);
    const after = Math.max(0, Number.parseInt(url.searchParams.get('after') ?? '0', 10) || 0);
    const limit = Math.min(
      500,
      Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '200', 10) || 200),
    );
    const items = store.list(after, limit + 1);
    return json(200, { items: items.slice(0, limit), more: items.length > limit });
  }
  if (request.method === 'POST' && path === '/ack') {
    const body: unknown = await request.json().catch(() => null);
    const upTo = (body as { upTo?: unknown } | null)?.upTo;
    if (typeof upTo !== 'number' || !Number.isInteger(upTo) || upTo < 0)
      return fail(400, 'upTo must be a whole number');
    store.ack(upTo);
    return json(200, { ok: true, waiting: store.count() });
  }
  if (request.method === 'POST' && path === '/chat') {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const chat = body?.chat;
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (typeof chat !== 'string' || text === '' || text.length > MAX_CHAT_TEXT) {
      return fail(400, `Needs chat and text (1 to ${String(MAX_CHAT_TEXT)} characters)`);
    }
    const known = store.getChat(chat);
    if (known === null) return fail(404, 'The visitor has left this chat');
    if (known.messages >= MAX_CHAT_MESSAGES) return fail(429, 'This chat is full');
    const file = body?.file as { id?: unknown; name?: unknown; size?: unknown } | undefined;
    const sent =
      typeof file?.id === 'string' && typeof file.name === 'string' && typeof file.size === 'number'
        ? { id: file.id, name: file.name.slice(0, 200), size: file.size }
        : undefined;
    return json(201, { id: store.addReply(chat, text, now().toISOString(), sent) });
  }
  if (request.method === 'PUT' && path === '/chat') {
    const body = (await request.json().catch(() => null)) as { ai?: unknown } | null;
    if (typeof body?.ai !== 'boolean') return fail(400, 'Needs ai: true or false');
    store.setChoice('chat_ai', body.ai ? 'yes' : 'no');
    return json(200, { ok: true });
  }
  if (path.startsWith('/chat/files/')) {
    const id = path.slice('/chat/files/'.length);
    if (request.method === 'PUT') {
      const chat = request.headers.get('x-chat') ?? '';
      if (store.getChat(chat) === null) return fail(404, 'The visitor has left this chat');
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > MAX_CHAT_FILE_BYTES + 4096) return fail(413, 'Larger than 5 MB');
      return store.addChatFile(id, chat, bytes)
        ? json(200, { ok: true })
        : fail(429, 'Too many files are waiting');
    }
    if (request.method === 'DELETE') {
      store.dropChatFile(id);
      return json(200, { ok: true });
    }
    const file = store.chatFile(id);
    return file === null
      ? fail(404, 'This file is no longer here')
      : new Response(file.bytes, {
          headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
  }
  if (path === '/ai') return aiOwner({ request, scope: 'owner', path, store, now });
  if (request.method === 'GET' && path === '/live')
    return json(200, { visitors: store.live(now()) });
  if (request.method === 'PUT' && path === '/help') {
    const raw = await readLimited(request, MAX_HELP_BYTES);
    if (raw === null) return fail(413, 'The help centre is too big (3 MB at most)');
    const body = (() => {
      try {
        return JSON.parse(raw) as { title?: unknown; articles?: unknown; language?: unknown };
      } catch {
        return null;
      }
    })();
    const articles = Array.isArray(body?.articles) ? (body.articles as unknown[]) : null;
    const title = body?.title;
    const valid =
      typeof title === 'string' &&
      title.trim() !== '' &&
      title.length <= 200 &&
      articles !== null &&
      articles.length <= 500 &&
      articles.every((a) => {
        const x = a as Record<string, unknown>;
        return (
          typeof x.slug === 'string' &&
          SLUG.test(x.slug) &&
          x.slug.length <= 100 &&
          typeof x.title === 'string' &&
          typeof x.html === 'string' &&
          typeof x.text === 'string' &&
          typeof x.updatedAt === 'string' &&
          (x.category === null || typeof x.category === 'string') &&
          (x.versions === undefined || areVersions(x.versions))
        );
      });
    if (!valid) return fail(400, 'Needs a title and up to 500 articles');
    const language = body?.language;
    store.setChoice(
      'help_language',
      typeof language === 'string' && LANGUAGE.test(language) ? language : 'en',
    );
    store.replaceHelp(title.trim(), articles as HelpArticle[]);
    return json(200, { ok: true, articles: articles.length });
  }
  if (request.method === 'PUT' && ['/portal', '/quotes', '/checks', '/helpers'].includes(path)) {
    const raw = await readLimited(request, MAX_HELP_BYTES);
    if (raw === null) return fail(413, 'The portal is too big (3 MB at most)');
    const body = (() => {
      try {
        return JSON.parse(raw) as { entries?: unknown; add?: unknown };
      } catch {
        return null;
      }
    })();
    const entries = Array.isArray(body?.entries) ? (body.entries as unknown[]) : null;
    const b64 = /^[A-Za-z0-9_-]+$/;
    const valid =
      entries !== null &&
      entries.length <= 2000 &&
      entries.every((e) => {
        const x = e as Record<string, unknown>;
        return (
          typeof x.id === 'string' &&
          /^[0-9a-f]{64}$/.test(x.id) &&
          typeof x.expiresAt === 'string' &&
          !Number.isNaN(Date.parse(x.expiresAt)) &&
          typeof x.iv === 'string' &&
          b64.test(x.iv) &&
          typeof x.ct === 'string' &&
          b64.test(x.ct) &&
          x.ct.length <= 200_000
        );
      });
    if (!valid) return fail(400, 'Needs up to 2000 entries, each with id, expiresAt, iv and ct');
    store.replacePortal(
      (entries as PortalEntry[]).map((e) => ({
        id: e.id,
        expiresAt: e.expiresAt,
        iv: e.iv,
        ct: e.ct,
      })),
      path.slice(1) as PortalTable,
      body?.add === true,
    );
    store.forgetOldUploads(now());
    // "adds" tells the app that this relay takes more pages with add: true, and shows plans.
    return json(200, { ok: true, entries: entries.length, adds: true });
  }
  if (request.method === 'PUT' && path === '/withdraw') {
    const body = (await request.json().catch(() => null)) as { page?: unknown } | null;
    if (body?.page !== null && !isWithdrawInfo(body?.page)) return fail(400, 'Not a page');
    store.setChoice('withdraw', body.page === null ? '' : JSON.stringify(body.page));
    return json(200, { ok: true });
  }
  if (request.method === 'PUT' && path === '/signing') {
    const body = (await request.json().catch(() => null)) as { keep?: unknown } | null;
    const keep = Array.isArray(body?.keep) ? (body.keep as unknown[]) : null;
    if (keep === null || keep.length > 2000 || !keep.every((k) => DOCUMENT_ID.test(String(k)))) {
      return fail(400, 'Needs up to 2000 ids to keep');
    }
    return json(200, { missing: store.keepSigning(keep as string[]) });
  }
  if (request.method === 'PUT' && path.startsWith('/signing/')) {
    const raw = await readLimited(request, 1_900_000); // One value holds at most 2 MB.
    if (raw === null) return fail(413, 'The document is too big');
    const e = (() => {
      try {
        return JSON.parse(raw) as Record<string, unknown> | null;
      } catch {
        return null;
      }
    })();
    const text = /^[A-Za-z0-9_-]+$/;
    if (
      typeof e?.expiresAt !== 'string' ||
      Number.isNaN(Date.parse(e.expiresAt)) ||
      typeof e.iv !== 'string' ||
      !text.test(e.iv) ||
      typeof e.ct !== 'string' ||
      !text.test(e.ct)
    ) {
      return fail(400, 'Needs expiresAt, iv and ct');
    }
    store.saveSigning({
      id: path.slice('/signing/'.length),
      expiresAt: e.expiresAt,
      iv: e.iv,
      ct: e.ct,
    });
    return json(200, { ok: true });
  }
  if (request.method === 'PUT' && path === '/status') {
    // It is stored as one value, and a Durable Object keeps at most 2 MB in one.
    const raw = await readLimited(request, 1024 * 1024);
    if (raw === null) return fail(413, 'The status page is too big (1 MB at most)');
    const p = cleanStatus(raw);
    if (p === null) return fail(400, 'Needs a title, updatedAt, services and incidents');
    store.replaceStatus(p.services.length + p.incidents.length === 0 ? null : p);
    return json(200, { ok: true });
  }
  if (request.method === 'PUT' && (path === '/documents' || path === '/portal/files')) {
    const inPortal = path === '/portal/files';
    const body = (await request.json().catch(() => null)) as { links?: unknown } | null;
    const links = Array.isArray(body?.links) ? (body.links as Record<string, unknown>[]) : null;
    const valid =
      links !== null &&
      links.length <= (inPortal ? MAX_PORTAL_FILES : MAX_DOCUMENTS) &&
      links.every(
        (l) =>
          typeof l.id === 'string' &&
          DOCUMENT_ID.test(l.id) &&
          typeof l.expiresAt === 'string' &&
          !Number.isNaN(Date.parse(l.expiresAt)),
      );
    if (!valid) return fail(400, 'Needs a list of links, each with id and expiresAt');
    const missing = store.keepDocuments(
      links.map((l) => ({
        id: String(l.id),
        expiresAt: new Date(String(l.expiresAt)).toISOString(),
      })),
      inPortal ? 'portal_files' : 'documents',
    );
    return json(200, { ok: true, missing });
  }
  if (path.startsWith('/portal/uploads/')) {
    const id = path.slice('/portal/uploads/'.length);
    if (request.method === 'DELETE') {
      store.dropPortalUpload(id);
      return json(200, { ok: true });
    }
    const bytes = store.portalUpload(id);
    return bytes === null
      ? fail(404, 'This file is no longer here')
      : new Response(bytes, {
          headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
        });
  }
  if (request.method === 'PUT' && /^\/(?:documents|portal\/files)\//.test(path)) {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > MAX_DOCUMENT_BYTES) return fail(413, 'The file is larger than 10 MB');
    if (bytes.byteLength < 28) return fail(400, 'Not an encrypted file');
    const table = path.startsWith('/portal/') ? 'portal_files' : 'documents';
    return store.saveDocument(path.slice(path.lastIndexOf('/') + 1), bytes, table)
      ? json(200, { ok: true })
      : fail(404, 'That link is not on');
  }
  if (request.method === 'PUT' && path === '/pages') {
    const raw = await readLimited(request, MAX_HELP_BYTES);
    if (raw === null) return fail(413, 'The pages are too big (3 MB at most)');
    const body = (() => {
      try {
        return JSON.parse(raw) as { pages?: unknown };
      } catch {
        return null;
      }
    })();
    const pages = Array.isArray(body?.pages) ? (body.pages as unknown[]) : null;
    const text = (v: unknown, max: number) =>
      typeof v === 'string' && v.trim() !== '' && v.length <= max;
    const valid =
      pages !== null &&
      pages.length <= 100 &&
      pages.every((p) => {
        const x = p as Record<string, unknown>;
        return (
          text(x.slug, 80) &&
          SLUG.test(String(x.slug)) &&
          text(x.title, 200) &&
          (x.description === null || text(x.description, 300)) &&
          typeof x.accent === 'string' &&
          typeof x.html === 'string' &&
          x.html.length <= 500_000 &&
          (x.test === undefined || isTest(x.test))
        );
      });
    if (!valid) return fail(400, 'Needs up to 100 pages, each with a slug, title and html');
    const clean = (pages as LandingPageData[]).map((p) => ({
      slug: p.slug,
      title: p.title,
      description: p.description,
      accent: p.accent,
      html: p.html,
      ...(p.test === undefined
        ? {}
        : { test: { id: p.test.id, title: p.test.title, html: p.test.html } }),
    }));
    store.replacePages(clean);
    return json(200, { ok: true, pages: clean.length });
  }
  if (request.method === 'PUT' && path === '/surveys') {
    const raw = await readLimited(request, MAX_SURVEYS_BYTES);
    if (raw === null) return fail(413, 'The surveys are too big (1 MB at most)');
    const surveys = (() => {
      try {
        return readSurveys(JSON.parse(raw));
      } catch {
        return null;
      }
    })();
    if (surveys === null) return fail(400, 'Needs up to 200 surveys, each with questions');
    store.replaceSurveys(surveys);
    return json(200, { ok: true, surveys: surveys.length });
  }
  if (request.method === 'PUT' && path === '/popups') {
    const raw = await readLimited(request, MAX_HELP_BYTES);
    if (raw === null) return fail(413, 'The pop-ups are too big (3 MB at most)');
    const body = (() => {
      try {
        return JSON.parse(raw) as { popups?: unknown };
      } catch {
        return null;
      }
    })();
    const popups = Array.isArray(body?.popups) ? (body.popups as unknown[]) : null;
    if (popups === null || popups.length > 100 || !popups.every(isPopup)) {
      return fail(400, 'Needs up to 100 pop-ups, each with a form, title and settings');
    }
    store.replacePopups(popups);
    return json(200, { ok: true, popups: popups.length });
  }
  if (request.method === 'PUT' && path === '/reviews') {
    const body = (await request.json().catch(() => null)) as { reviews?: unknown } | null;
    const reviews = Array.isArray(body?.reviews) ? (body.reviews as unknown[]) : null;
    if (reviews === null || reviews.length > 50 || !reviews.every(isReview)) {
      return fail(400, 'Needs up to 50 reviews');
    }
    store.setChoice('reviews', JSON.stringify(reviews));
    return json(200, { ok: true, reviews: reviews.length });
  }
  if (request.method === 'PUT' && path === '/forms') {
    const body = (await request.json().catch(() => null)) as { forms?: unknown } | null;
    const forms = Array.isArray(body?.forms) ? (body.forms as unknown[]) : null;
    const valid =
      forms !== null &&
      forms.length <= 1000 &&
      forms.every((f) => {
        const x = (f ?? {}) as Record<string, unknown>;
        return (
          /^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(x.id)) &&
          (x.left === null || (Number.isInteger(x.left) && Number(x.left) >= 0)) &&
          (x.closesAt === null ||
            (typeof x.closesAt === 'string' && !Number.isNaN(Date.parse(x.closesAt)))) &&
          typeof x.message === 'string' &&
          x.message.trim() !== '' &&
          x.message.length <= 500 &&
          (x.files === undefined ||
            (Array.isArray(x.files) &&
              x.files.length <= MAX_FORM_FILES &&
              x.files.every((k) => typeof k === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(k)))) &&
          (x.pay === undefined || isPayPage(x.pay)) &&
          (x.price === undefined || isFormPrice(x.price))
        );
      });
    if (!valid)
      return fail(400, 'Needs up to 1000 forms, each with id, left, closesAt and message');
    store.replaceForms(
      (forms as FormStateData[]).map((f) => ({
        id: f.id,
        left: f.left,
        closesAt: f.closesAt === null ? null : new Date(f.closesAt).toISOString(),
        message: f.message,
        ...(f.files === undefined ? {} : { files: f.files }),
        ...(f.pay === undefined ? {} : { pay: { url: f.pay.url, label: f.pay.label } }),
        ...(f.price === undefined ? {} : { price: f.price }),
      })),
    );
    // Tells the app what this relay can do (core/relay/relayCan.ts).
    return json(200, {
      ok: true,
      forms: forms.length,
      can: [
        'files',
        'pays',
        'cards',
        'surveys',
        'topics',
        'checks',
        'withdraw',
        'reviews',
        'helpers',
        'about',
        'calls',
      ],
    });
  }
  if (request.method === 'PUT' && path === '/booking') {
    const raw = await readLimited(request, MAX_BOOKING_BYTES);
    if (raw === null) return fail(413, 'The booking pages are too big (3 MB at most)');
    const body = (() => {
      try {
        return JSON.parse(raw) as { timeZone?: unknown; pages?: unknown };
      } catch {
        return null;
      }
    })();
    const pages = Array.isArray(body?.pages) ? (body.pages as unknown[]) : null;
    const zone = body?.timeZone;
    const text = (v: unknown, max: number) =>
      typeof v === 'string' && v.trim() !== '' && v.length <= max;
    const valid =
      text(zone, 64) &&
      pages !== null &&
      pages.length <= 50 &&
      pages.every((p) => {
        const x = p as Record<string, unknown>;
        return (
          text(x.slug, 60) &&
          SLUG.test(String(x.slug)) &&
          text(x.title, 200) &&
          (x.description === null || text(x.description, 2000)) &&
          (x.location === null || text(x.location, 500)) &&
          typeof x.durationMinutes === 'number' &&
          Number.isInteger(x.durationMinutes) &&
          x.durationMinutes > 0 &&
          Array.isArray(x.slots) &&
          x.slots.length <= 1000 &&
          (x.slots as unknown[]).every((t) => {
            const y = t as Record<string, unknown>;
            return (
              text(y.start, 40) &&
              !Number.isNaN(Date.parse(String(y.start))) &&
              text(y.day, 60) &&
              text(y.time, 20) &&
              (y.left === undefined || (Number.isInteger(y.left) && Number(y.left) > 0)) &&
              (y.hosts === undefined ||
                (Array.isArray(y.hosts) && y.hosts.every((h) => text(h, 60)))) &&
              (y.rooms === undefined ||
                (typeof y.rooms === 'object' &&
                  y.rooms !== null &&
                  Object.values(y.rooms).every((n) => Number.isInteger(n) && Number(n) > 0)))
            );
          }) &&
          (x.dayLeft === undefined ||
            (typeof x.dayLeft === 'object' &&
              x.dayLeft !== null &&
              Object.values(x.dayLeft).every((n) => Number.isInteger(n) && Number(n) > 0))) &&
          (x.pay === undefined || isPayPage(x.pay)) &&
          (x.waiting === undefined || text(x.waiting, 10)) &&
          (x.fee === undefined || text(x.fee, 500)) &&
          (x.addOns === undefined ||
            (Array.isArray(x.addOns) && x.addOns.length <= 10 && x.addOns.every(isAddOn))) &&
          (x.hosts === undefined || (Array.isArray(x.hosts) && x.hosts.every(isBookingHost))) &&
          (x.questions === undefined ||
            (Array.isArray(x.questions) &&
              x.questions.length <= 30 &&
              x.questions.every(isBookingQuestion)))
        );
      });
    if (!valid) return fail(400, 'Needs a timeZone and up to 50 pages of up to 1000 times');
    const clean = (pages as BookingPageData[]).map((p) => ({
      slug: p.slug,
      title: p.title,
      description: p.description,
      durationMinutes: p.durationMinutes,
      location: p.location,
      slots: p.slots.map((t) => ({
        start: t.start,
        day: t.day,
        time: t.time,
        ...(t.left === undefined ? {} : { left: t.left }),
        ...(t.hosts === undefined ? {} : { hosts: t.hosts }),
        ...(t.rooms === undefined ? {} : { rooms: t.rooms }),
      })),
      ...(p.hosts === undefined
        ? {}
        : { hosts: p.hosts.map((h) => ({ id: h.id, name: h.name, photo: h.photo })) }),
      ...(p.questions === undefined
        ? {}
        : {
            questions: p.questions.map((q) => ({
              key: q.key,
              label: q.label,
              type: q.type,
              required: q.required,
              ...(q.options === undefined ? {} : { options: q.options }),
            })),
          }),
      ...(p.addOns === undefined
        ? {}
        : { addOns: p.addOns.map((a) => ({ name: a.name, minutes: a.minutes, price: a.price })) }),
      ...(p.waiting === undefined ? {} : { waiting: p.waiting }),
      ...(p.fee === undefined ? {} : { fee: p.fee }),
      ...(p.dayLeft === undefined ? {} : { dayLeft: p.dayLeft }),
      ...(p.pay === undefined ? {} : { pay: { url: p.pay.url, label: p.pay.label } }),
    }));
    store.replaceBooking(String(zone), clean);
    return json(200, { ok: true, pages: clean.length });
  }
  if (request.method === 'PATCH' && path === '/config') {
    const body: unknown = await request.json().catch(() => null);
    const name = (body as { businessName?: unknown } | null)?.businessName;
    if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
      return fail(400, 'businessName must be 1 to 200 characters');
    }
    store.setConfig({ ...config, businessName: name.trim() });
    return json(200, { ok: true });
  }
  return fail(404, 'Not found');
}

/** A published status page with only the fields it may have, or null if it isn't one. */
function cleanStatus(raw: string): StatusPageData | null {
  const text = (v: unknown, max: number): v is string =>
    typeof v === 'string' && v.trim() !== '' && v.length <= max;
  /** As written by us, never as sent: the page shows it as it is. */
  const time = (v: unknown): string | null =>
    text(v, 40) && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
  const list = (v: unknown, max: number): v is Record<string, unknown>[] =>
    Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'object' && x !== null);
  let p: Record<string, unknown> | null;
  try {
    p = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  const updatedAt = time(p?.updatedAt);
  if (!text(p?.title, 250) || updatedAt === null) return null;
  if (!list(p.services, 100) || !list(p.incidents, 100)) return null;
  const services: StatusPageData['services'] = [];
  for (const { name, description, state } of p.services) {
    const known = SERVICE_STATES.find((s) => s === state);
    if (!text(name, 100) || known === undefined) return null;
    services.push({ name, description: text(description, 300) ? description : null, state: known });
  }
  const incidents: StatusPageData['incidents'] = [];
  for (const { title, service, updates, ...i } of p.incidents) {
    const startedAt = time(i.startedAt);
    const resolvedAt = time(i.resolvedAt);
    if (!text(title, 200) || startedAt === null || !list(updates, 50)) return null;
    if (resolvedAt === null && i.resolvedAt !== null) return null;
    const notes: { message: string; at: string }[] = [];
    for (const { message, ...u } of updates) {
      const at = time(u.at);
      if (!text(message, 2000) || at === null) return null;
      notes.push({ message, at });
    }
    const about = text(service, 100) ? service : null;
    incidents.push({ title, service: about, startedAt, resolvedAt, updates: notes });
  }
  return { title: p.title, updatedAt, services, incidents };
}

const isKey = (v: unknown): v is { x: string; y: string } =>
  typeof v === 'object' &&
  v !== null &&
  /^[A-Za-z0-9_-]{43}$/.test(String((v as { x?: unknown }).x)) &&
  /^[A-Za-z0-9_-]{43}$/.test(String((v as { y?: unknown }).y));

/** Sets up a new site; answers with the pull key, which is shown only this once. */
async function adminSetup({ request, path, store, now }: SiteRequest): Promise<Response> {
  const siteId = /^\/setup\/([A-Za-z0-9_-]{16,64})$/.exec(path)?.[1];
  if (request.method !== 'PUT' || siteId === undefined) return fail(404, 'Not found');
  if (store.getConfig() !== null) return fail(409, 'This site is already set up');
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const businessName = body?.businessName;
  const trackingKey = body?.trackingKey;
  if (
    typeof businessName !== 'string' ||
    businessName.trim() === '' ||
    businessName.length > 200 ||
    typeof trackingKey !== 'string' ||
    trackingKey.length < 32 ||
    trackingKey.length > 200 ||
    !isKey(body?.publicKey)
  ) {
    return fail(400, 'Needs businessName, trackingKey (32+ characters) and publicKey {x, y}');
  }
  const pullKey = `samr_${randomToken()}`;
  store.setConfig({
    siteId,
    businessName: businessName.trim(),
    trackingKey,
    pullKeyHash: await sha256Hex(pullKey),
    publicKey: { x: body.publicKey.x, y: body.publicKey.y },
    createdAt: now().toISOString(),
  });
  return json(201, { siteId, pullKey });
}

export async function handleSite(req: SiteRequest): Promise<Response> {
  if (req.scope === 'admin') return adminSetup(req);
  const config = req.store.getConfig();
  if (config === null) return fail(404, 'Not found');
  if (req.scope === 'owner') return ownerRoute(req, config);
  const matches = publicRoutes.filter((r) => r.pattern.test(req.path));
  if (matches.length === 0) return fail(404, 'Not found');
  const route = matches.find((r) => r.method === req.request.method);
  if (route === undefined) {
    return fail(405, 'Method not allowed', { Allow: matches.map((r) => r.method).join(', ') });
  }
  return route.run(req, config, route.pattern.exec(req.path)?.[1] ?? '');
}

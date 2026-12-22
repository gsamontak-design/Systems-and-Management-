import type { Ctx } from '../crm/context.js';
import { emailHealth } from '../insights/emailHealth.js';
import { getSettings } from '../settings/settings.js';
import { templateFiles } from './attachments.js';
import { sampleContent } from './emailContent.js';
import { brokenPersonalLinks, linksWithoutFallback } from './personalLinks.js';
import { recordTags } from './recordFields.js';
import { expandSaved } from './savedBlockText.js';
import { getTemplate, renderBody, TEMPLATE_TAG } from './templates.js';

/**
 * What in an email mail services may take for spam, or that would look wrong, before it is
 * sent. Read on this computer: no link is visited and nothing is sent anywhere. It finds
 * common mistakes; no check can promise that an email reaches the inbox.
 */
export interface EmailFinding {
  level: 'fix' | 'look';
  text: string;
}
export interface EmailCheck {
  findings: EmailFinding[];
  /** The size of the email's own text and design, without pictures and files. */
  kilobytes: number;
}

const WORDS = [
  '100% free',
  'act now',
  'cash bonus',
  'click here',
  'congratulations you',
  'double your',
  'earn money',
  'extra income',
  'guaranteed',
  'limited time only',
  'make money',
  'miracle',
  'no catch',
  'no obligation',
  'no risk',
  'once in a lifetime',
  'risk-free',
  'this is not spam',
  'urgent',
  'winner',
  'you have been selected',
];
const SHORTENERS =
  /^(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly|rebrand\.ly|cutt\.ly|shorturl\.at)$/i;
/** Gmail is known to cut off longer emails at about this size, with a link to read the rest. */
const GMAIL_KB = 100;

const quoted = (list: string[]) =>
  [...new Set(list)]
    .slice(0, 4)
    .map((x) => `“${x}”`)
    .join(', ');

/** Words that often come with spam, whole words only. */
export function riskyWords(text: string): string[] {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}%-]+/gu, ' ')} `;
  return WORDS.filter((w) => t.includes(` ${w} `));
}

export function subjectFindings(subject: string): EmailFinding[] {
  const out: EmailFinding[] = [];
  const words = subject.replace(TEMPLATE_TAG, '');
  const letters = words.replace(/[^\p{L}]/gu, '');
  const capitals = letters.replace(/[^\p{Lu}]/gu, '');
  if (letters.length >= 8 && capitals.length > letters.length * 0.6) {
    out.push({ level: 'fix', text: 'The subject is nearly all capitals. Write it normally.' });
  }
  if ((words.match(/!/g) ?? []).length > 1) {
    out.push({ level: 'look', text: 'The subject has more than one exclamation mark.' });
  }
  if (/^\s*(?:re|fwd?)\s*:/i.test(words)) {
    out.push({
      level: 'fix',
      text: 'The subject starts like a reply or a forward, which misleads people and is against the law in some countries.',
    });
  }
  if (words.trim().length > 70) {
    out.push({ level: 'look', text: 'The subject is long, so phones will cut it off.' });
  }
  return out;
}

const host = (url: string) => new URL(url).hostname.replace(/^www\./, '').toLowerCase();

export function linkFindings(html: string): EmailFinding[] {
  const plain: string[] = [];
  const short: string[] = [];
  const numbers: string[] = [];
  const other: string[] = [];
  for (const m of html.matchAll(/<a [^>]*href="(https?:[^"]+)"[^>]*>(.*?)<\/a>/gs)) {
    const url = (m[1] ?? '').replaceAll('&amp;', '&');
    if (!URL.canParse(url)) continue;
    const label = (m[2] ?? '').replace(/<[^>]+>/g, '').trim();
    const to = host(url);
    if (url.startsWith('http:')) plain.push(label || to);
    if (SHORTENERS.test(to)) short.push(to);
    if (/^[\d.]+$/.test(to) || to.startsWith('[')) numbers.push(label || to);
    const named = /^(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/?#]\S*)?$/i.exec(
      label,
    );
    const said = named?.[1]?.toLowerCase();
    if (said !== undefined && to !== said && !to.endsWith(`.${said}`)) other.push(label);
  }
  return [
    ...(other.length === 0
      ? []
      : [
          {
            level: 'fix' as const,
            text: `The link ${quoted(other)} shows one site and goes to another, as fake emails do. Use words, or the real address.`,
          },
        ]),
    ...(numbers.length === 0
      ? []
      : [
          {
            level: 'fix' as const,
            text: `The link ${quoted(numbers)} goes to a number, not a site’s name.`,
          },
        ]),
    ...(short.length === 0
      ? []
      : [
          {
            level: 'fix' as const,
            text: `Shortened links (${[...new Set(short)].join(', ')}) hide where they go, so spam filters distrust them. Use the full address.`,
          },
        ]),
    ...(plain.length === 0
      ? []
      : [
          {
            level: 'look' as const,
            text: `The link ${quoted(plain)} is not secure (http). Use https if the site has it.`,
          },
        ]),
  ];
}

/** Checks a saved email as it would be sent now. */
export function emailCheck(ctx: Ctx, templateId: string): EmailCheck {
  const t = getTemplate(ctx, templateId);
  const settings = getSettings(ctx);
  const body = expandSaved(ctx, t.body);
  const { html, text } = renderBody(sampleContent(ctx, t.body));
  const kilobytes = Math.ceil(Buffer.byteLength(html) / 1024);
  const findings: EmailFinding[] = [...subjectFindings(t.subject)];
  const fix = (words: string) => findings.push({ level: 'fix', text: words });
  const look = (words: string) => findings.push({ level: 'look', text: words });

  if (settings === null) {
    fix('Your business details are missing. Marketing emails must show who you are and where.');
  } else if (t.kind === 'marketing' && settings.publicBaseUrl === undefined) {
    look(
      'People can only unsubscribe by replying, as SAM has no web address yet. Connect the website relay in Settings to add a link.',
    );
  }
  const risky = riskyWords(`${t.subject} ${text}`);
  if (risky.length > 0) {
    look(
      `Words that often come with spam: ${quoted(risky)}. One is rarely a problem; several together can be.`,
    );
  }
  findings.push(...linkFindings(html));
  const broken = brokenPersonalLinks(body);
  if (broken.length > 0) {
    fix(
      `Nobody will get the link ${quoted(broken)}: a personal detail can’t be part of the site’s name.`,
    );
  }
  const maybe = linksWithoutFallback(body);
  if (maybe.length > 0) {
    look(`People without an address of their own won’t get the link ${quoted(maybe)}.`);
  }

  const pictures = [...html.matchAll(/<img [^>]*alt="([^"]*)"/g)];
  if (pictures.length > 0 && text.replace(/https?:\S+/g, '').trim().length < 100) {
    look(
      'It is mostly pictures. Many people see them switched off, and spam often hides words in them. Add some text.',
    );
  }
  if (pictures.some((p) => (p[1] ?? '').trim() === '')) {
    look('A picture has no description, so people who can’t see it won’t know what it is.');
  }

  const words = `${t.subject}\n${body}`;
  // Those inside a link's address have their own line above.
  const blank = [...words.replace(/\]\([^)]*\)/g, ']').matchAll(TEMPLATE_TAG)]
    .filter(
      (m) =>
        m[2] === undefined &&
        /^(?:firstName|lastName|fullName|phone|company\.name|custom\.)/.test(m[1] ?? ''),
    )
    .map((m) => m[1] ?? '');
  if (blank.length > 0) {
    look(
      `These are left blank for people SAM doesn’t have them for: ${quoted(blank)}. Add other words after a |, like {{firstName | there}}.`,
    );
  }
  const kinds = new Set(recordTags(words).map((x) => x.split('.')[0]));
  if (kinds.size > 0) {
    look(
      `It uses details of a ${[...kinds].join(' and a ')}. People without an open one only get it if every such detail has other words after a |.`,
    );
  }

  if (kilobytes > GMAIL_KB) {
    fix(`It is ${String(kilobytes)} KB long. Gmail cuts off emails over about 100 KB.`);
  }
  if (t.kind === 'marketing' && templateFiles(ctx, t.id).length > 0) {
    look('Files on a marketing email make spam filters wary. A link to the file is safer.');
  }
  if (t.kind === 'marketing') for (const a of emailHealth(ctx).advice) look(a);
  return { findings: findings.sort((a, b) => a.level.localeCompare(b.level)), kilobytes };
}

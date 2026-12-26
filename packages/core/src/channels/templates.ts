import { z } from 'zod';
import { isSamError, SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import type { Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { getSegment, isInSegment } from '../crm/segments.js';
import { notFound, parseInput } from '../crm/validation.js';
import { sharedFieldValues } from '../workflows/sharedValues.js';
import { recordFieldNames } from './recordFields.js';
import { expandSaved, savedIn } from './savedBlockText.js';
import { clearContentApproval } from '../marketing/contentApprovals.js';

/**
 * Email templates are written in very simple text:
 *   - a blank line starts a new paragraph
 *   - lines starting with "- " make a bullet list
 *   - **bold** and [link text](https://example.com)
 *   - personal fields: {{firstName}}, or with a fallback {{firstName | there}}
 * No HTML or code is ever taken from the template, so nothing unsafe can be injected.
 */
export interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  body: string;
  kind: 'marketing' | 'transactional';
  /** The email topic it belongs to, if any (see topics.ts). */
  topic: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  subject: string;
  body: string;
  kind: 'marketing' | 'transactional';
  topic: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): EmailTemplate => ({
  id: r.id,
  name: r.name,
  subject: r.subject,
  body: r.body,
  kind: r.kind,
  topic: r.topic,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** A {{tag}} with an optional | fallback. */
export const TEMPLATE_TAG = /\{\{\s*([a-zA-Z0-9_.-]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;
const BUILT_IN_FIELDS = [
  'firstName',
  'lastName',
  'fullName',
  'email',
  'phone',
  'company.name',
  'business.name',
];

/** Fields a template may use, this workspace's custom ones and a deal's or ticket's included. */
export function templateFields(ctx: Ctx): string[] {
  return [
    ...BUILT_IN_FIELDS,
    ...listCustomFields(ctx, 'contact').map((d) => `custom.${d.key}`),
    ...Object.keys(sharedFieldValues(ctx)),
    ...recordFieldNames(ctx),
  ];
}

function unknownTags(ctx: Ctx, ...texts: string[]): string[] {
  const allowed = new Set(templateFields(ctx));
  const bad = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(TEMPLATE_TAG)) {
      const field = m[1] ?? '';
      if (!allowed.has(field)) bad.add(field);
    }
  }
  return [...bad];
}

const templateInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    subject: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((s) => !/[\r\n]/.test(s), 'must be one line'),
    body: z.string().trim().min(1).max(50_000),
    kind: z.enum(['marketing', 'transactional']).optional(),
    topic: z.string().min(1).nullable().optional(),
  })
  .strict();
export type TemplateInput = z.input<typeof templateInput>;

export function assertKnownTags(ctx: Ctx, subject: string, body: string): void {
  const bad = unknownTags(ctx, subject, body);
  if (bad.length > 0) {
    throw new SamError(
      'VALIDATION',
      `Unknown personal field${bad.length > 1 ? 's' : ''}: ${bad.map((b) => `{{${b}}}`).join(', ')}`,
      {
        details: { issues: bad.map((b) => ({ path: 'body', message: `unknown field ${b}` })) },
      },
    );
  }
}

function checkSaved(ctx: Ctx, body: string): void {
  const there = ctx.db.prepare('SELECT 1 FROM email_saved_blocks WHERE id = ?');
  if (savedIn(body).some((id) => there.get(id) === undefined)) {
    throw new SamError(
      'VALIDATION',
      'A saved block in this email is gone. Take it out and save again',
    );
  }
}

function checkTopic(ctx: Ctx, topic: string | null | undefined): void {
  if (topic === null || topic === undefined) return;
  if (ctx.db.prepare('SELECT 1 FROM email_topics WHERE key = ?').get(topic) === undefined) {
    throw new SamError('VALIDATION', `There is no email topic "${topic}"`);
  }
}

function assertNameFree(ctx: Ctx, name: string, selfId?: string): void {
  const row = ctx.db.prepare('SELECT id FROM email_templates WHERE name = ?').get(name) as
    { id: string } | undefined;
  if (row !== undefined && row.id !== selfId) {
    throw new SamError('CONFLICT', `A template called "${name}" already exists`, {
      details: { existingId: row.id },
    });
  }
}

export function createTemplate(ctx: Ctx, input: TemplateInput): EmailTemplate {
  const v = parseInput(templateInput, input, 'email template');
  assertKnownTags(ctx, v.subject, v.body);
  checkSaved(ctx, v.body);
  checkTopic(ctx, v.topic);
  assertNameFree(ctx, v.name);
  const at = timestamp(ctx);
  const row: Row = {
    id: ctx.newId(),
    name: v.name,
    subject: v.subject,
    body: v.body,
    kind: v.kind ?? 'marketing',
    topic: v.topic ?? null,
    created_at: at,
    updated_at: at,
  };
  ctx.db
    .prepare(
      'INSERT INTO email_templates (id, name, subject, body, kind, topic, created_at, updated_at) VALUES (@id, @name, @subject, @body, @kind, @topic, @created_at, @updated_at)',
    )
    .run(row);
  return fromRow(row);
}

export function getTemplate(ctx: Ctx, id: string): EmailTemplate {
  const row = ctx.db.prepare('SELECT * FROM email_templates WHERE id = ?').get(id) as
    Row | undefined;
  if (row === undefined) throw notFound('Email template', id);
  return fromRow(row);
}

export function listTemplates(ctx: Ctx): EmailTemplate[] {
  return (ctx.db.prepare('SELECT * FROM email_templates ORDER BY name').all() as Row[]).map(
    fromRow,
  );
}

export function updateTemplate(ctx: Ctx, id: string, patch: Partial<TemplateInput>): EmailTemplate {
  const current = getTemplate(ctx, id);
  const v = parseInput(
    templateInput,
    {
      name: current.name,
      subject: current.subject,
      body: current.body,
      kind: current.kind,
      topic: current.topic,
      ...patch,
    },
    'email template',
  );
  assertKnownTags(ctx, v.subject, v.body);
  checkSaved(ctx, v.body);
  checkTopic(ctx, v.topic);
  assertNameFree(ctx, v.name, id);
  ctx.db
    .prepare(
      'UPDATE email_templates SET name = ?, subject = ?, body = ?, kind = ?, topic = ?, updated_at = ? WHERE id = ?',
    )
    .run(v.name, v.subject, v.body, v.kind ?? current.kind, v.topic ?? null, timestamp(ctx), id);
  if (v.subject !== current.subject || v.body !== current.body || v.kind !== current.kind)
    clearContentApproval(ctx, 'email', id);
  return getTemplate(ctx, id);
}

export function deleteTemplate(ctx: Ctx, id: string): void {
  getTemplate(ctx, id);
  ctx.db.prepare('DELETE FROM email_templates WHERE id = ?').run(id);
}

/** Values for personal fields for one contact. Missing values are empty strings. */
export function fieldValues(
  ctx: Ctx,
  contact: Contact,
  businessName: string,
): Record<string, string> {
  const values: Record<string, string> = {
    firstName: contact.firstName ?? '',
    lastName: contact.lastName ?? '',
    fullName: [contact.firstName, contact.lastName].filter((x) => x !== null).join(' '),
    email: contact.email ?? '',
    phone: contact.phone ?? '',
    'company.name': contact.companyId === null ? '' : getCompany(ctx, contact.companyId).name,
    'business.name': businessName,
    ...sharedFieldValues(ctx),
  };
  for (const [key, value] of Object.entries(contact.custom))
    values[`custom.${key}`] = String(value);
  return values;
}

/** Fills in {{fields}}. Values are inserted as plain text; escaping happens when HTML is built. */
export function fillFields(text: string, values: Record<string, string>): string {
  return text.replace(TEMPLATE_TAG, (_m, field: string, fallback: string | undefined) => {
    const value = values[field] ?? '';
    return value.trim() === '' ? (fallback ?? '') : value;
  });
}

export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

const LINK = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BOLD = /\*\*([^*]+)\*\*/g;
/** A block that is only `>> [label](url)` shows as a button. */
const BUTTON = /^>> \[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
/** A block that is only `![alt](https://…)` (or an added picture, `sam:<id>`) shows as a picture. */
const IMAGE = /^!\[([^\]]*)\]\((https?:\/\/[^\s)]+|sam:[A-Za-z0-9_-]{6,64})\)$/;
/** The same picture as a link: `[![alt](sam:<id>)](https://…)`. */
const LINKED_IMAGE =
  /^\[(!\[[^\]]*\]\((?:https?:\/\/[^\s)]+|sam:[A-Za-z0-9_-]{6,64})\))\]\((https?:\/\/[^\s)]+)\)$/;
/** First line of a block, e.g. `% align=center color=#ffffff bg=#0a84ff`: that block's look. */
const STYLE = /^% (?:(?:align=(?:left|center|right)|(?:color|bg)=#[0-9a-fA-F]{6}) ?)+$/;
/** A block on its own, e.g. `%% bg=#f5f5f7 card=#ffffff text=#1d1d1f accent=#0a84ff font=serif`. */
const DESIGN =
  /^%% (?:(?:(?:bg|card|text|accent)=#[0-9a-fA-F]{6}|font=(?:sans|serif|rounded|modern|elegant)) ?)+$/;
const FONTS: Record<string, string> = {
  sans: 'system-ui,-apple-system,Helvetica,Arial,sans-serif',
  serif: 'Georgia,"Times New Roman",serif',
  rounded: '"SF Pro Rounded",ui-rounded,"Trebuchet MS",sans-serif',
  modern: '"Helvetica Neue",Helvetica,Arial,sans-serif',
  elegant: 'Palatino,"Palatino Linotype","Book Antiqua",Georgia,serif',
};
/**
 * Designer blocks start with a `::` line: `:: space 32`, `:: social` (then one [Name](url)
 * per line), `:: video [Watch](url)`, `:: countdown 2026-12-31 Sale ends`, `:: product`
 * (then its lines, shown in a box) and `:: columns` (lines, with `||` between columns).
 */
const SPACE = /^:: space (\d{1,3})$/;
const VIDEO = /^:: video \[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
const COUNTDOWN = /^:: countdown (\d{4}-\d{2}-\d{2})(?: (.+))?$/;
const YOUTUBE = /(?:youtube\.com\/watch\?v=|youtu\.be\/)([A-Za-z0-9_-]{11})/;
const ONE_LINK = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/;
const DAY_MS = 86_400_000;

/** "3 days to go" until the end of `date`, as the email is sent. */
function countdownText(date: string, now: Date): string {
  const days = Math.ceil((Date.parse(`${date}T23:59:59Z`) - now.getTime()) / DAY_MS);
  if (Number.isNaN(days) || days < 1) return 'It has ended';
  return days === 1 ? 'Last day' : `${String(days)} days to go`;
}
/** Only keys the patterns above allowed, so every value is a safe word or #hex colour. */
const looks = (line: string): Record<string, string> =>
  Object.fromEntries(
    line
      .split(' ')
      .slice(1)
      .filter(Boolean)
      .map((p) => p.split('=') as [string, string]),
  );

/** First line of a block (before its look), e.g. `%? on=<list id>`: who gets that block. */
const CONDITION = /^%\? (on|not)=([A-Za-z0-9_-]{1,64})$/;
export interface BlockCondition {
  listId: string;
  /** True: only people on the list get the block. False: only people who aren't. */
  on: boolean;
}

function splitCondition(whole: string): { condition: BlockCondition | null; block: string } {
  const first = whole.split('\n')[0] ?? '';
  const m = CONDITION.exec(first);
  return m === null
    ? { condition: null, block: whole }
    : {
        condition: { listId: m[2] ?? '', on: m[1] === 'on' },
        block: whole.slice(first.length).trim(),
      };
}

const splitBlocks = (source: string): string[] =>
  source
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');

/**
 * The email body for one contact, with saved blocks in place and without the blocks meant for
 * other people. A block whose
 * list is gone (or whose rules no longer work) is left out. Empty when nothing is left.
 */
export function bodyFor(ctx: Ctx, body: string, contactId: string): string {
  const kept = splitBlocks(expandSaved(ctx, body)).flatMap((whole) => {
    const { condition, block } = splitCondition(whole);
    if (condition === null) return [block];
    try {
      return isInSegment(ctx, condition.listId, contactId) === condition.on ? [block] : [];
    } catch (error) {
      if (!isSamError(error)) throw error;
      return [];
    }
  });
  return kept.every((b) => DESIGN.test(b)) ? '' : kept.join('\n\n');
}

/** Who gets a block, in plain words for previews. */
export function conditionWords(ctx: Ctx, c: BlockCondition): string {
  try {
    const { name } = getSegment(ctx, c.listId);
    return c.on ? `Only for people on “${name}”` : `Only for people not on “${name}”`;
  } catch (error) {
    if (!isSamError(error, 'NOT_FOUND')) throw error;
    return 'Hidden for everyone: its list was deleted';
  }
}

export interface RenderedBody {
  text: string;
  html: string;
  links: string[];
}

/**
 * Turns filled-in template text into a plain-text and an HTML version. Every character
 * from the template and the contact is escaped; only our own tags make it into the HTML.
 * `wrapLink` lets the caller swap each link for a tracked one. `picture` says where an added
 * picture comes from (an inline attachment when sent, the picture itself in a preview).
 * Blocks for some people only are all shown here (bodyFor leaves them out); a preview gives
 * `condition` to say above each one who gets it.
 */
export function renderBody(
  source: string,
  wrapLink: (url: string) => string = (u) => u,
  options: {
    now?: Date;
    picture?: (id: string) => string;
    condition?: (c: BlockCondition) => string;
  } = {},
): RenderedBody {
  const now = options.now ?? new Date();
  const picture = options.picture ?? ((id: string) => `cid:${id}@sam`);
  const links: string[] = [];
  const src = (url: string) => (url.startsWith('sam:') ? picture(url.slice(4)) : url);
  const inline = (line: string): string => {
    let out = '';
    let last = 0;
    for (const m of line.matchAll(LINK)) {
      const url = m[2] ?? '';
      links.push(url);
      out += escapeHtml(line.slice(last, m.index)).replace(BOLD, '<strong>$1</strong>');
      out += `<a href="${escapeHtml(wrapLink(url))}">${escapeHtml(m[1] ?? '')}</a>`;
      last = m.index + m[0].length;
    }
    return out + escapeHtml(line.slice(last)).replace(BOLD, '<strong>$1</strong>');
  };
  const conditions = new Map<number, BlockCondition>();
  const all = splitBlocks(source);
  const designBlock = all.find((b) => DESIGN.test(b));
  const design = designBlock === undefined ? {} : looks(designBlock);
  const accent = design.accent ?? '#1f6f5c';
  const blocks = all
    .filter((b) => b !== designBlock)
    .map((whole, i) => {
      const { condition, block } = splitCondition(whole);
      if (condition !== null) conditions.set(i, condition);
      return block;
    });
  /** One block's HTML; inside columns and product boxes each line is a block of its own. */
  const renderBlock = (whole: string, nested = false): string => {
    const first = whole.split('\n')[0] ?? '';
    const look = STYLE.test(first) ? looks(first) : {};
    const block = STYLE.test(first) ? whole.slice(first.length).trim() : whole;
    const lines = block.split('\n');
    const button = BUTTON.exec(block);
    const [, inside, target] = LINKED_IMAGE.exec(block) ?? [];
    const image = IMAGE.exec(inside ?? block);
    const kind = nested ? null : /^:: (\w+)/.exec(lines[0] ?? '')?.[1];
    let out: string;
    if (lines.length === 1 && /^-{3,}$/.test(block)) out = '<hr>';
    else if (lines.length === 1 && image !== null) {
      const picture = `<img src="${escapeHtml(src(image[2] ?? ''))}" alt="${escapeHtml(image[1] ?? '')}" style="max-width:100%;height:auto;border:0">`;
      if (target !== undefined) links.push(target);
      out = `<p>${target === undefined ? picture : `<a href="${escapeHtml(wrapLink(target))}">${picture}</a>`}</p>`;
    } else if (lines.length === 1 && button !== null) {
      const url = button[2] ?? '';
      links.push(url);
      // A button's colours are the button's own, not a box around it.
      out = `<p><a class="button" href="${escapeHtml(wrapLink(url))}" style="display:inline-block;padding:12px 22px;border-radius:6px;background:${look.bg ?? accent};color:${look.color ?? '#ffffff'};text-decoration:none;font-weight:600">${escapeHtml(button[1] ?? '')}</a></p>`;
      if (look.align === undefined) return out;
      return `<div style="text-align:${look.align}">${out}</div>`;
    } else if (lines.length === 1 && SPACE.test(block)) {
      const px = Math.min(120, Number(SPACE.exec(block)?.[1]));
      return `<div style="height:${String(px)}px;line-height:${String(px)}px">&nbsp;</div>`;
    } else if (lines.length === 1 && VIDEO.test(block)) {
      const [, label = '', url = ''] = VIDEO.exec(block) ?? [];
      links.push(url);
      const href = escapeHtml(wrapLink(url));
      const id = YOUTUBE.exec(url)?.[1];
      // Mail apps can't play video, so the email shows a still that opens it.
      out =
        id === undefined
          ? `<p><a href="${href}" style="display:block;padding:48px 16px;border-radius:8px;background:#1d1d1f;color:#ffffff;text-align:center;text-decoration:none;font-weight:600">&#9654; ${escapeHtml(label)}</a></p>`
          : `<p><a href="${href}"><img src="https://img.youtube.com/vi/${id}/hqdefault.jpg" alt="${escapeHtml(label)}" style="max-width:100%;height:auto;border:0;border-radius:8px"></a><br><a href="${href}">&#9654; ${escapeHtml(label)}</a></p>`;
    } else if (lines.length === 1 && COUNTDOWN.test(block)) {
      const [, date = '', words] = COUNTDOWN.exec(block) ?? [];
      out =
        `<p style="font-size:28px;font-weight:700;margin:0">${countdownText(date, now)}</p>` +
        (words === undefined ? '' : `<p style="margin-top:4px">${inline(words)}</p>`);
      out = `<div style="text-align:${look.align ?? 'center'}">${out}</div>`;
    } else if (kind === 'social') {
      const items = lines.slice(1).flatMap((l) => {
        const m = ONE_LINK.exec(l);
        if (m === null) return [];
        links.push(m[2] ?? '');
        return [
          `<a href="${escapeHtml(wrapLink(m[2] ?? ''))}" style="display:inline-block;margin:4px;padding:6px 14px;border-radius:999px;border:1px solid #d2d2d7;color:inherit;text-decoration:none">${escapeHtml(m[1] ?? '')}</a>`,
        ];
      });
      out = `<p style="text-align:${look.align ?? 'center'}">${items.join(' ')}</p>`;
    } else if (kind === 'product' || kind === 'columns') {
      const cols = lines
        .slice(1)
        .join('\n')
        .split(/^\|\|$/m)
        .slice(0, 3)
        .map((c) =>
          c
            .split('\n')
            .filter((l) => l.trim() !== '')
            .map((l) => renderBlock(l, true))
            .join(''),
        );
      // shortcut: columns stay side by side on phones too; add a media query if Sam wants them to stack.
      out =
        kind === 'product'
          ? `<div style="border:1px solid #d2d2d7;border-radius:12px;padding:16px">${cols[0] ?? ''}</div>`
          : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${cols
              .map(
                (c) =>
                  `<td valign="top" width="${String(Math.floor(100 / cols.length))}%" style="padding:8px">${c}</td>`,
              )
              .join('')}</tr></table>`;
    } else {
      const heading = /^(#{2,3}) (.+)$/.exec(block);
      if (lines.length === 1 && heading !== null) {
        const tag = heading[1] === '##' ? 'h2' : 'h3';
        out = `<${tag}>${inline(heading[2] ?? '')}</${tag}>`;
      } else if (lines.every((l) => l.startsWith('- '))) {
        out = `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
      } else if (lines.every((l) => /^\d{1,3}\. /.test(l))) {
        out = `<ol>${lines.map((l) => `<li>${inline(l.replace(/^\d{1,3}\. /, ''))}</li>`).join('')}</ol>`;
      } else out = `<p>${lines.map(inline).join('<br>')}</p>`;
    }
    const css = [
      look.align === undefined ? '' : `text-align:${look.align}`,
      look.color === undefined ? '' : `color:${look.color}`,
      look.bg === undefined ? '' : `background:${look.bg};padding:12px 16px;border-radius:8px`,
    ].filter(Boolean);
    return css.length === 0 ? out : `<div style="${css.join(';')}">${out}</div>`;
  };
  const html = blocks
    .map((b, i) => {
      const condition = conditions.get(i);
      if (condition === undefined || options.condition === undefined) return renderBlock(b);
      return `<div style="border-left:3px solid #8e8e93;padding-left:12px"><p style="margin:0;font-size:12px;color:#6e6e73">${escapeHtml(options.condition(condition))}</p>${renderBlock(b)}</div>`;
    })
    .join('\n');
  /** The plain-text copy of a designer block (`::` line), or the block as it is. */
  const plain = (b: string): string => {
    const lines = b.split('\n');
    const head = lines[0] ?? '';
    if (SPACE.test(head)) return '';
    const video = VIDEO.exec(head);
    if (video !== null) return `${video[1] ?? ''} (${video[2] ?? ''})`;
    const count = COUNTDOWN.exec(head);
    if (count !== null)
      return [countdownText(count[1] ?? '', now), count[2]].filter(Boolean).join('\n');
    if (/^:: (social|product|columns)$/.test(head)) {
      return lines
        .slice(1)
        .filter((l) => l !== '||' && l.trim() !== '')
        .map((l) => l.replace(IMAGE, '$1'))
        .join('\n');
    }
    return b;
  };
  const text = blocks
    .map((b) => (STYLE.test(b.split('\n')[0] ?? '') ? b.split('\n').slice(1).join('\n') : b))
    .map(plain)
    .filter((b) => !/^-{3,}$/.test(b))
    .map((b) => {
      const [, inside, target = ''] = LINKED_IMAGE.exec(b) ?? [];
      const alt = (inside ?? b).replace(IMAGE, '$1');
      return inside === undefined ? alt : alt === '' ? target : `[${alt}](${target})`;
    })
    .filter((b) => b.trim() !== '')
    .join('\n\n')
    .replace(/^>> /gm, '')
    .replace(/^#{2,3} /gm, '')
    .replace(LINK, '$1 ($2)')
    .replace(BOLD, '$1');
  if (designBlock !== undefined) {
    const page = `background:${design.bg ?? '#ffffff'};padding:24px 12px`;
    const card = [
      'max-width:600px;margin:0 auto;padding:24px;border-radius:12px',
      `background:${design.card ?? '#ffffff'}`,
      `color:${design.text ?? '#1d1d1f'}`,
      `font-family:${FONTS[design.font ?? 'sans'] ?? ''}`,
    ].join(';');
    return {
      text,
      html: `<div style="${page}"><div style="${card.replaceAll('"', "'")}">\n${html}\n</div></div>`,
      links,
    };
  }
  return { text, html, links };
}

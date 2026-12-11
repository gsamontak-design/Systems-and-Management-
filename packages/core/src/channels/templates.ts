import { z } from 'zod';
import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import type { Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { notFound, parseInput } from '../crm/validation.js';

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

const TAG = /\{\{\s*([a-zA-Z0-9_.-]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;
const BUILT_IN_FIELDS = [
  'firstName',
  'lastName',
  'fullName',
  'email',
  'phone',
  'company.name',
  'business.name',
];

/** Fields a template may use, including this workspace's custom contact fields. */
export function templateFields(ctx: Ctx): string[] {
  return [...BUILT_IN_FIELDS, ...listCustomFields(ctx, 'contact').map((d) => `custom.${d.key}`)];
}

function unknownTags(ctx: Ctx, ...texts: string[]): string[] {
  const allowed = new Set(templateFields(ctx));
  const bad = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(TAG)) {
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

function checkTags(ctx: Ctx, subject: string, body: string): void {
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
  checkTags(ctx, v.subject, v.body);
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
  checkTags(ctx, v.subject, v.body);
  checkTopic(ctx, v.topic);
  assertNameFree(ctx, v.name, id);
  ctx.db
    .prepare(
      'UPDATE email_templates SET name = ?, subject = ?, body = ?, kind = ?, topic = ?, updated_at = ? WHERE id = ?',
    )
    .run(v.name, v.subject, v.body, v.kind ?? current.kind, v.topic ?? null, timestamp(ctx), id);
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
  };
  for (const [key, value] of Object.entries(contact.custom))
    values[`custom.${key}`] = String(value);
  return values;
}

/** Fills in {{fields}}. Values are inserted as plain text; escaping happens when HTML is built. */
export function fillFields(text: string, values: Record<string, string>): string {
  return text.replace(TAG, (_m, field: string, fallback: string | undefined) => {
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
/** A block that is only `![alt](https://…)` shows as a picture. */
const IMAGE = /^!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)$/;
/** First line of a block, e.g. `% align=center color=#ffffff bg=#0a84ff`: that block's look. */
const STYLE = /^% (?:(?:align=(?:left|center|right)|(?:color|bg)=#[0-9a-fA-F]{6}) ?)+$/;
/** A block on its own, e.g. `%% bg=#f5f5f7 card=#ffffff text=#1d1d1f accent=#0a84ff font=serif`. */
const DESIGN =
  /^%% (?:(?:(?:bg|card|text|accent)=#[0-9a-fA-F]{6}|font=(?:sans|serif|rounded)) ?)+$/;
const FONTS: Record<string, string> = {
  sans: 'system-ui,-apple-system,Helvetica,Arial,sans-serif',
  serif: 'Georgia,"Times New Roman",serif',
  rounded: '"SF Pro Rounded",ui-rounded,"Trebuchet MS",sans-serif',
};
/** Only keys the patterns above allowed, so every value is a safe word or #hex colour. */
const looks = (line: string): Record<string, string> =>
  Object.fromEntries(
    line
      .split(' ')
      .slice(1)
      .filter(Boolean)
      .map((p) => p.split('=') as [string, string]),
  );

export interface RenderedBody {
  text: string;
  html: string;
  links: string[];
}

/**
 * Turns filled-in template text into a plain-text and an HTML version. Every character
 * from the template and the contact is escaped; only our own tags make it into the HTML.
 * `wrapLink` lets the caller swap each link for a tracked one.
 */
export function renderBody(
  source: string,
  wrapLink: (url: string) => string = (u) => u,
): RenderedBody {
  const links: string[] = [];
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
  const all = source
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');
  const designBlock = all.find((b) => DESIGN.test(b));
  const design = designBlock === undefined ? {} : looks(designBlock);
  const accent = design.accent ?? '#1f6f5c';
  const blocks = all.filter((b) => b !== designBlock);
  const html = blocks
    .map((whole) => {
      const first = whole.split('\n')[0] ?? '';
      const look = STYLE.test(first) ? looks(first) : {};
      const block = STYLE.test(first) ? whole.slice(first.length).trim() : whole;
      const lines = block.split('\n');
      const button = BUTTON.exec(block);
      const image = IMAGE.exec(block);
      let out: string;
      if (lines.length === 1 && /^-{3,}$/.test(block)) out = '<hr>';
      else if (lines.length === 1 && image !== null) {
        out = `<p><img src="${escapeHtml(image[2] ?? '')}" alt="${escapeHtml(image[1] ?? '')}" style="max-width:100%;height:auto;border:0"></p>`;
      } else if (lines.length === 1 && button !== null) {
        const url = button[2] ?? '';
        links.push(url);
        // A button's colours are the button's own, not a box around it.
        out = `<p><a class="button" href="${escapeHtml(wrapLink(url))}" style="display:inline-block;padding:12px 22px;border-radius:6px;background:${look.bg ?? accent};color:${look.color ?? '#ffffff'};text-decoration:none;font-weight:600">${escapeHtml(button[1] ?? '')}</a></p>`;
        if (look.align === undefined) return out;
        return `<div style="text-align:${look.align}">${out}</div>`;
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
    })
    .join('\n');
  const text = blocks
    .map((b) => (STYLE.test(b.split('\n')[0] ?? '') ? b.split('\n').slice(1).join('\n') : b))
    .filter((b) => !/^-{3,}$/.test(b))
    .map((b) => b.replace(IMAGE, '$1'))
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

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
  const blocks = source
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');
  const html = blocks
    .map((block) => {
      const lines = block.split('\n');
      if (lines.length === 1 && /^-{3,}$/.test(block)) return '<hr>';
      const button = BUTTON.exec(block);
      if (lines.length === 1 && button !== null) {
        const url = button[2] ?? '';
        links.push(url);
        return `<p><a class="button" href="${escapeHtml(wrapLink(url))}" style="display:inline-block;padding:12px 22px;border-radius:6px;background:#1f6f5c;color:#ffffff;text-decoration:none;font-weight:600">${escapeHtml(button[1] ?? '')}</a></p>`;
      }
      const heading = /^(#{2,3}) (.+)$/.exec(block);
      if (lines.length === 1 && heading !== null) {
        const tag = heading[1] === '##' ? 'h2' : 'h3';
        return `<${tag}>${inline(heading[2] ?? '')}</${tag}>`;
      }
      if (lines.every((l) => l.startsWith('- '))) {
        return `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
      }
      if (lines.every((l) => /^\d{1,3}\. /.test(l))) {
        return `<ol>${lines.map((l) => `<li>${inline(l.replace(/^\d{1,3}\. /, ''))}</li>`).join('')}</ol>`;
      }
      return `<p>${lines.map(inline).join('<br>')}</p>`;
    })
    .join('\n');
  const text = blocks
    .filter((b) => !/^-{3,}$/.test(b))
    .join('\n\n')
    .replace(/^>> /gm, '')
    .replace(/^#{2,3} /gm, '')
    .replace(LINK, '$1 ($2)')
    .replace(BOLD, '$1');
  return { text, html, links };
}

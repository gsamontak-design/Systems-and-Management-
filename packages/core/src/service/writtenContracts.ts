import { z } from 'zod';
import { SamError } from '../errors.js';
import { TEMPLATE_TAG } from '../channels/templates.js';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import {
  BOTTOM,
  LEFT,
  letterhead,
  pageNumbers,
  RIGHT,
  type DocumentFile,
} from '../revenue/documentPdf.js';
import { businessDate, businessToday, formatDate } from '../revenue/documents.js';
import { formatMoney } from '../revenue/money.js';
import { drawPdf, PdfWriter, printable, wrapText } from '../revenue/pdf.js';
import { getQuote, quoteLabel } from '../revenue/quotes.js';
import { getSettings } from '../settings/settings.js';
import { getContract } from './contracts.js';

/**
 * Written contracts: the text a customer signs. A contract starts from a template or from
 * nothing, takes standard clauses from the library, and has {{fields}} that fill in the
 * customer, deal and quote. Each change is kept as a new version. Once signed it never changes
 * (the database refuses). For support hours and renewals it links to a service contract.
 */
export interface ContractSection {
  title: string;
  body: string;
}
export interface ContractClause extends ContractSection {
  id: string;
  updatedAt: string;
}
export interface ContractTemplate {
  id: string;
  name: string;
  sections: ContractSection[];
  updatedAt: string;
}
export type WrittenContractStatus = 'draft' | 'sent' | 'signed' | 'declined';

export interface WrittenContract {
  id: string;
  /** Shown as C-1001. */
  number: number;
  title: string;
  status: WrittenContractStatus;
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  dealId: string | null;
  dealName: string | null;
  quoteId: string | null;
  quoteNumber: number | null;
  serviceContractId: string | null;
  serviceContractName: string | null;
  version: number;
  startsOn: string | null;
  endsOn: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface WrittenContractDetail extends WrittenContract {
  sections: ContractSection[];
  /** The same text with its fields filled in. */
  filled: { title: string; sections: ContractSection[] };
  /** Fields that have nothing to fill in yet, by the name people know. */
  missing: string[];
  versions: {
    version: number;
    title: string;
    sections: ContractSection[];
    byName: string | null;
    createdAt: string;
  }[];
}

/** What a contract can fill in by itself. */
export const CONTRACT_FIELDS = [
  { key: 'customer.name', label: 'Customer: name' },
  { key: 'customer.email', label: 'Customer: email' },
  { key: 'company.name', label: 'Customer: company' },
  { key: 'business.name', label: 'Your business: name' },
  { key: 'business.address', label: 'Your business: address' },
  { key: 'contract.number', label: 'Contract: number' },
  { key: 'contract.start', label: 'Contract: start date' },
  { key: 'contract.end', label: 'Contract: end date' },
  { key: 'today', label: 'Date the contract is sent' },
  { key: 'deal.name', label: 'Deal: name' },
  { key: 'deal.amount', label: 'Deal: amount' },
  { key: 'quote.number', label: 'Quote: number' },
  { key: 'quote.total', label: 'Quote: total' },
] as const;

const title = z.string().trim().min(1).max(200);
const sectionSchema = z
  .object({ title: title.max(200), body: z.string().trim().min(1).max(20_000) })
  .strict();
const sectionsSchema = z.array(sectionSchema).max(100);
const link = z.string().min(1).max(100).nullable();
const day = z.iso.date().nullable();
const patchSchema = z
  .object({
    title,
    sections: sectionsSchema,
    contactId: link,
    companyId: link,
    dealId: link,
    quoteId: link,
    serviceContractId: link,
    startsOn: day,
    endsOn: day,
  })
  .partial()
  .strict();
const createSchema = patchSchema.extend({ templateId: z.string().min(1).optional() }).strict();
export type WrittenContractPatch = z.input<typeof patchSchema>;
export type WrittenContractInput = z.input<typeof createSchema>;

function checkFields(texts: string[]): void {
  const known = new Set<string>(CONTRACT_FIELDS.map((f) => f.key));
  const bad = new Set(texts.flatMap((t) => [...t.matchAll(TEMPLATE_TAG)].map((m) => m[1] ?? '')));
  for (const k of known) bad.delete(k);
  if (bad.size > 0) {
    throw new SamError(
      'VALIDATION',
      `SAM can't fill in ${[...bad].map((b) => `{{${b}}}`).join(', ')}. Pick a field from the list instead.`,
    );
  }
}
const textsOf = (sections: ContractSection[]) => sections.flatMap((s) => [s.title, s.body]);

// ---------------------------------------------------------------- Clauses and templates

function assertFree(ctx: Ctx, sql: string, name: string, id: string | undefined): void {
  const row = ctx.db.prepare(sql).get(name) as { id: string } | undefined;
  if (row !== undefined && row.id !== id) {
    throw new SamError('CONFLICT', `There is already one called "${name}"`);
  }
}

export function listClauses(ctx: Ctx): ContractClause[] {
  return ctx.db
    .prepare('SELECT id, title, body, updated_at AS updatedAt FROM contract_clauses ORDER BY title')
    .all() as ContractClause[];
}

/** Adds a clause to the library (no id) or changes one. Contracts already written keep theirs. */
export function saveClause(ctx: Ctx, input: ContractSection, id?: string): ContractClause {
  const v = parseInput(sectionSchema, input, 'clause');
  checkFields([v.title, v.body]);
  assertFree(ctx, 'SELECT id FROM contract_clauses WHERE title = ?', v.title, id);
  const key = id ?? ctx.newId();
  const at = timestamp(ctx);
  if (id !== undefined && !listClauses(ctx).some((c) => c.id === id)) throw notFound('Clause', id);
  ctx.db
    .prepare(
      `INSERT INTO contract_clauses VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
         title = excluded.title, body = excluded.body, updated_at = excluded.updated_at`,
    )
    .run(key, v.title, v.body, at, at);
  return { id: key, title: v.title, body: v.body, updatedAt: at };
}

export function deleteClause(ctx: Ctx, id: string): void {
  if (ctx.db.prepare('DELETE FROM contract_clauses WHERE id = ?').run(id).changes === 0) {
    throw notFound('Clause', id);
  }
}

export function listContractTemplates(ctx: Ctx): ContractTemplate[] {
  const rows = ctx.db
    .prepare(
      'SELECT id, name, sections, updated_at AS updatedAt FROM contract_templates ORDER BY name',
    )
    .all() as (Omit<ContractTemplate, 'sections'> & { sections: string })[];
  return rows.map((r) => ({ ...r, sections: JSON.parse(r.sections) as ContractSection[] }));
}

export function getContractTemplate(ctx: Ctx, id: string): ContractTemplate {
  const found = listContractTemplates(ctx).find((t) => t.id === id);
  if (found === undefined) throw notFound('Contract template', id);
  return found;
}

export function saveContractTemplate(
  ctx: Ctx,
  input: { name: string; sections: ContractSection[] },
  id?: string,
): ContractTemplate {
  const v = parseInput(
    z.object({ name: title.max(100), sections: sectionsSchema.min(1) }).strict(),
    input,
    'contract template',
  );
  checkFields(textsOf(v.sections));
  assertFree(ctx, 'SELECT id FROM contract_templates WHERE name = ?', v.name, id);
  if (id !== undefined) getContractTemplate(ctx, id);
  const key = id ?? ctx.newId();
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `INSERT INTO contract_templates VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
         name = excluded.name, sections = excluded.sections, updated_at = excluded.updated_at`,
    )
    .run(key, v.name, JSON.stringify(v.sections), at, at);
  return getContractTemplate(ctx, key);
}

export function deleteContractTemplate(ctx: Ctx, id: string): void {
  ctx.db
    .prepare('DELETE FROM contract_templates WHERE id = ?')
    .run(getContractTemplate(ctx, id).id);
}

// ---------------------------------------------------------------- Contracts

interface Row {
  id: string;
  number: number;
  title: string;
  status: WrittenContractStatus;
  contact_id: string | null;
  contact_name: string | null;
  company_id: string | null;
  company_name: string | null;
  deal_id: string | null;
  deal_name: string | null;
  quote_id: string | null;
  quote_number: number | null;
  service_contract_id: string | null;
  service_name: string | null;
  version: number;
  sections: string;
  starts_on: string | null;
  ends_on: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT = `SELECT w.*, co.name AS company_name, d.name AS deal_name, q.number AS quote_number,
    s.name AS service_name,
    coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email)
      AS contact_name
  FROM written_contracts w LEFT JOIN contacts c ON c.id = w.contact_id
  LEFT JOIN companies co ON co.id = w.company_id LEFT JOIN deals d ON d.id = w.deal_id
  LEFT JOIN quotes q ON q.id = w.quote_id
  LEFT JOIN service_contracts s ON s.id = w.service_contract_id`;

const fromRow = (r: Row): WrittenContract => ({
  id: r.id,
  number: r.number,
  title: r.title,
  status: r.status,
  contactId: r.contact_id,
  contactName: r.contact_name,
  companyId: r.company_id,
  companyName: r.company_name,
  dealId: r.deal_id,
  dealName: r.deal_name,
  quoteId: r.quote_id,
  quoteNumber: r.quote_number,
  serviceContractId: r.service_contract_id,
  serviceContractName: r.service_name,
  version: r.version,
  startsOn: r.starts_on,
  endsOn: r.ends_on,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const contractLabel = (c: { number: number }) => `C-${String(c.number)}`;

/** What each field stands for in this contract; null while there is nothing to fill in. */
function fieldValues(ctx: Ctx, w: WrittenContract): Record<string, string | null> {
  const settings = getSettings(ctx);
  const contact = w.contactId === null ? null : getContact(ctx, w.contactId);
  const companyId = w.companyId ?? contact?.companyId ?? null;
  const deal = w.dealId === null ? null : getDeal(ctx, w.dealId);
  const quote = w.quoteId === null ? null : getQuote(ctx, w.quoteId);
  const date = (d: string | null) => (d === null ? null : formatDate(d));
  return {
    'customer.name': w.contactName,
    'customer.email': contact?.email ?? null,
    'company.name': companyId === null ? null : getCompany(ctx, companyId).name,
    'business.name': settings?.businessName ?? null,
    'business.address': settings?.postalAddress ?? null,
    'contract.number': contractLabel(w),
    'contract.start': date(w.startsOn),
    'contract.end': date(w.endsOn),
    today: formatDate(businessToday(ctx)),
    'deal.name': deal?.name ?? null,
    'deal.amount': deal?.amountCents == null ? null : formatMoney(deal.amountCents, deal.currency),
    'quote.number': quote === null ? null : quoteLabel(quote),
    'quote.total': quote === null ? null : formatMoney(quote.totalCents, quote.currency),
  };
}

export function getWrittenContract(ctx: Ctx, id: string): WrittenContractDetail {
  const row = ctx.db.prepare(`${SELECT} WHERE w.id = ?`).get(id) as Row | undefined;
  if (row === undefined) throw notFound('Contract', id);
  const w = fromRow(row);
  const sections = JSON.parse(row.sections) as ContractSection[];
  const values = fieldValues(ctx, w);
  const missing = new Set<string>();
  const fill = (text: string) =>
    text.replace(TEMPLATE_TAG, (_, key: string, fallback: string | undefined) => {
      const value = values[key] ?? fallback;
      if (value !== undefined && value !== '') return value;
      const name = CONTRACT_FIELDS.find((f) => f.key === key)?.label ?? key;
      missing.add(name);
      return `[${name}]`;
    });
  const filled = {
    title: fill(w.title),
    sections: sections.map((s) => ({ title: fill(s.title), body: fill(s.body) })),
  };
  const versions = ctx.db
    .prepare(
      `SELECT version, title, sections, by_name AS byName, created_at AS createdAt
       FROM written_contract_versions WHERE written_contract_id = ? ORDER BY version DESC`,
    )
    .all(id) as (Omit<WrittenContractDetail['versions'][number], 'sections'> & {
    sections: string;
  })[];
  return {
    ...w,
    sections,
    filled,
    missing: [...missing],
    versions: versions.map((v) => ({
      ...v,
      sections: JSON.parse(v.sections) as ContractSection[],
    })),
  };
}

const listSchema = z
  .object({
    contactId: z.string().min(1).optional(),
    companyId: z.string().min(1).optional(),
    dealId: z.string().min(1).optional(),
    quoteId: z.string().min(1).optional(),
  })
  .strict();

/** Written contracts, newest first (at most 500). */
export function listWrittenContracts(
  ctx: Ctx,
  query: z.input<typeof listSchema> = {},
): WrittenContract[] {
  const q = parseInput(listSchema, query, 'contract list');
  return (
    ctx.db
      .prepare(
        `${SELECT} WHERE (@contactId IS NULL OR w.contact_id = @contactId)
           AND (@companyId IS NULL OR w.company_id = @companyId)
           AND (@dealId IS NULL OR w.deal_id = @dealId)
           AND (@quoteId IS NULL OR w.quote_id = @quoteId) ORDER BY w.number DESC LIMIT 500`,
      )
      .all({ contactId: null, companyId: null, dealId: null, quoteId: null, ...given(q) }) as Row[]
  ).map(fromRow);
}

type Links = Pick<
  WrittenContract,
  'contactId' | 'companyId' | 'dealId' | 'quoteId' | 'serviceContractId' | 'startsOn' | 'endsOn'
>;

/** The links checked, with the customer filled in from the deal, quote or service contract. */
function withLinks(ctx: Ctx, v: Partial<Links>, before: Links): Links {
  const next = { ...before, ...v };
  const from = [
    next.quoteId === null ? null : getQuote(ctx, next.quoteId),
    next.dealId === null ? null : getDeal(ctx, next.dealId),
    next.serviceContractId === null ? null : getContract(ctx, next.serviceContractId),
  ];
  for (const key of ['contactId', 'companyId'] as const) {
    if (v[key] === undefined) next[key] ??= from.find((x) => x?.[key] != null)?.[key] ?? null;
  }
  if (next.contactId !== null) getContact(ctx, next.contactId);
  if (next.companyId !== null) getCompany(ctx, next.companyId);
  if (next.startsOn !== null && next.endsOn !== null && next.endsOn < next.startsOn) {
    throw new SamError('VALIDATION', 'A contract can not end before it starts');
  }
  return next;
}

const NO_LINKS: Links = {
  contactId: null,
  companyId: null,
  dealId: null,
  quoteId: null,
  serviceContractId: null,
  startsOn: null,
  endsOn: null,
};
const linkColumns = (l: Links) => [
  l.contactId,
  l.companyId,
  l.dealId,
  l.quoteId,
  l.serviceContractId,
  l.startsOn,
  l.endsOn,
];

function keepVersion(ctx: Ctx, id: string, version: number, name: string, sections: string): void {
  ctx.db
    .prepare(
      `INSERT INTO written_contract_versions
         (id, written_contract_id, version, title, sections, by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.newId(), id, version, name, sections, ctx.actor?.name ?? null, timestamp(ctx));
}

export function createWrittenContract(
  ctx: Ctx,
  input: WrittenContractInput,
): WrittenContractDetail {
  const {
    templateId,
    title: name,
    sections,
    ...links
  } = parseInput(createSchema, input, 'contract');
  const template = templateId === undefined ? null : getContractTemplate(ctx, templateId);
  const label = name ?? template?.name;
  if (label === undefined) throw new SamError('VALIDATION', 'Give the contract a name');
  const text = sections ?? template?.sections ?? [];
  checkFields([label, ...textsOf(text)]);
  const l = withLinks(ctx, given(links), NO_LINKS);
  const id = ctx.newId();
  const at = timestamp(ctx);
  const json = JSON.stringify(text);
  ctx.db.transaction(() => {
    const { n } = ctx.db.prepare('SELECT max(number) AS n FROM written_contracts').get() as {
      n: number | null;
    };
    ctx.db
      .prepare(
        `INSERT INTO written_contracts (id, number, title, status, version, sections, contact_id,
           company_id, deal_id, quote_id, service_contract_id, starts_on, ends_on, created_at, updated_at)
         VALUES (?, ?, ?, 'draft', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, (n ?? 1000) + 1, label, json, ...linkColumns(l), at, at);
    keepVersion(ctx, id, 1, label, json);
  })();
  return getWrittenContract(ctx, id);
}

/**
 * Changes a contract. New words make a new version. One that was sent (or declined) becomes a
 * draft again, so what is out for signature stops; a signed one can only be linked, not changed.
 */
export function updateWrittenContract(
  ctx: Ctx,
  id: string,
  patch: WrittenContractPatch,
): WrittenContractDetail {
  const { title: name, sections, ...links } = parseInput(patchSchema, patch, 'contract change');
  const w = getWrittenContract(ctx, id);
  checkFields([name ?? '', ...textsOf(sections ?? [])]);
  const l = withLinks(ctx, given(links), w);
  const label = name ?? w.title;
  const json = JSON.stringify(sections ?? w.sections);
  const words = label !== w.title || json !== JSON.stringify(w.sections);
  // Everything that is printed on it; the service contract isn't.
  const facts =
    JSON.stringify(linkColumns({ ...l, serviceContractId: null })) !==
    JSON.stringify(linkColumns({ ...w, serviceContractId: null }));
  if (w.status === 'signed' && (words || facts)) {
    throw new SamError(
      'CONFLICT',
      `${contractLabel(w)} is signed, so it can't change. Start a new contract instead.`,
    );
  }
  ctx.db.transaction(() => {
    if (words || facts) {
      ctx.db
        .prepare(
          `UPDATE signature_requests SET status = 'cancelled', finished_at = ?
           WHERE written_contract_id = ? AND status = 'waiting'`,
        )
        .run(timestamp(ctx), id);
      ctx.db.prepare("UPDATE written_contracts SET status = 'draft' WHERE id = ?").run(id);
    }
    if (words) {
      const version = w.version + 1;
      ctx.db
        .prepare('UPDATE written_contracts SET title = ?, sections = ?, version = ? WHERE id = ?')
        .run(label, json, version, id);
      keepVersion(ctx, id, version, label, json);
    }
    ctx.db
      .prepare(
        `UPDATE written_contracts SET contact_id = ?, company_id = ?, deal_id = ?, quote_id = ?,
           service_contract_id = ?, starts_on = ?, ends_on = ?, updated_at = ? WHERE id = ?`,
      )
      .run(...linkColumns(l), timestamp(ctx), id);
  })();
  return getWrittenContract(ctx, id);
}

/** Deletes a draft or a declined contract; what is out for signature or signed is kept. */
export function deleteWrittenContract(ctx: Ctx, id: string): void {
  const w = getWrittenContract(ctx, id);
  if (w.status === 'sent' || w.status === 'signed') {
    throw new SamError('CONFLICT', `${contractLabel(w)} was ${w.status}, so it is kept`);
  }
  ctx.db.prepare('DELETE FROM written_contracts WHERE id = ?').run(id);
}

/** The contract as a PDF, with its fields filled in. `toSign`: a draft doesn't say so. */
export function writtenContractPdf(ctx: Ctx, id: string, toSign = false): DocumentFile {
  const w = getWrittenContract(ctx, id);
  const label = contractLabel(w);
  return drawPdf(() => {
    const pdf = new PdfWriter();
    pdf.addPage();
    let y = letterhead(ctx, pdf, {
      kind: 'Contract',
      label,
      contactId: w.contactId,
      companyId: w.companyId,
      facts: [
        ['Version', String(w.version)],
        ['Date', formatDate(businessDate(ctx, ctx.now()))],
        ...(w.startsOn === null
          ? []
          : [['Starts', formatDate(w.startsOn)] satisfies [string, string]]),
        ...(w.endsOn === null ? [] : [['Ends', formatDate(w.endsOn)] satisfies [string, string]]),
        ...(w.status === 'draft' && !toSign
          ? [['Status', 'draft'] satisfies [string, string]]
          : []),
      ],
    });
    const write = (text: string, size: number, bold: boolean, gap: number, keep = 0) => {
      for (const l of wrapText(printable(text, 'the contract'), RIGHT - LEFT, size, bold)) {
        if (y + gap + keep > BOTTOM) {
          pdf.addPage();
          y = 64;
        }
        pdf.text(l, LEFT, y, { size, bold, within: RIGHT - LEFT });
        y += gap;
      }
    };
    write(w.filled.title, 14, true, 18);
    y += 8;
    w.filled.sections.forEach((s, i) => {
      write(`${String(i + 1)}. ${s.title}`, 10.5, true, 15, 30);
      write(s.body, 10, false, 14);
      y += 10;
    });
    pageNumbers(pdf, label);
    return { name: `${label}.pdf`, bytes: pdf.finish(`Contract ${label}`) };
  });
}

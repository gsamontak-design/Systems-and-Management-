import { z } from 'zod';
import { CALL_OUTCOMES, LOG_KINDS, MEETING_OUTCOMES, logActivity } from '../crm/logging.js';
import { isSamError, SamError } from '../errors.js';
import {
  addNote,
  createTask,
  listNotes,
  listTasks,
  setTaskDone,
  TASK_PRIORITIES,
} from '../crm/activities.js';
import {
  createContact,
  findContactByEmail,
  getContact,
  LIFECYCLE_STAGES,
  listContacts,
  updateContact,
  type Contact,
} from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { checkFieldValues } from '../crm/customFields.js';
import { createDeal, listDeals } from '../crm/deals.js';
import { findTeamMember } from '../crm/owners.js';
import { parseInput } from '../crm/validation.js';
import { contactTimeline } from '../events/events.js';
import { searchArticles } from '../service/knowledge.js';
import { searchFiles } from '../service/knowledgeFiles.js';
import { createTicket, listTickets, TICKET_PRIORITIES } from '../service/tickets.js';
import { createInvoice, listInvoices, receivables, invoiceLabel } from '../revenue/invoices.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { convertCents, currencySetup } from '../revenue/currency.js';
import { customerPrice } from '../revenue/priceLists.js';
import { createProduct, listProducts, type Product } from '../revenue/products.js';
import { createQuote } from '../revenue/quotes.js';
import { createSegment } from '../crm/segments.js';
import { createTemplate } from '../channels/templates.js';
import { createSocialPost, SOCIAL_CHANNELS } from '../marketing/calendar.js';
import { listRecurringInvoices, recurringRevenue } from '../revenue/recurring.js';
import {
  contactRecords,
  createRecord,
  getObject,
  listObjects,
  listRecords,
} from '../crm/customObjects.js';
import { relatedRecords } from '../crm/recordRelations.js';
import { attributeRevenue, ATTRIBUTION_MODELS } from '../insights/attribution.js';
import { forecast } from '../insights/forecast.js';
import { PERIODS } from '../insights/period.js';
import { overview, REPORT_OBJECTS, runReport } from '../insights/reports.js';
import { hottestLeads } from '../insights/scoring.js';
import { nextBestActions } from './helpers.js';

/**
 * What the local AI may do. Every tool is a small, checked door into SAM:
 *   read   runs at once and shows the AI some data (never secrets or keys);
 *   write  is only planned: the person sees exactly what will change and presses OK.
 * Nothing here sends anything outside (no email, texts or web requests; quotes and invoices
 * are only drafted), so a trick hidden
 * in a customer's message can at worst suggest a change that the person then declines.
 */
export interface AiTool<P extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  kind: 'read' | 'write';
  params: P;
  /** Read tools: the answer. Write tools: checks the request and returns what will happen. */
  run: (ctx: Ctx, params: z.output<P>) => unknown;
}

export interface PreparedWrite {
  /** Plain words for the person, e.g. "Create a task “Call Ann” for Ann Lee". */
  summary: string;
  /** Does the change. Only called after the person agrees. */
  apply: (ctx: Ctx) => unknown;
}

const define = <P extends z.ZodType>(tool: AiTool<P>): AiTool => tool;

/**
 * The deal's contact. Small models sometimes repeat the deal's name as its contact ("Corporate
 * gifts"); when no one is called that, the deal simply has no contact.
 */
function dealContact(ctx: Ctx, dealName: string, ref: string) {
  try {
    return resolveContact(ctx, ref);
  } catch (e) {
    const fromName = dealName.toLowerCase().includes(ref.trim().toLowerCase());
    if (fromName && isSamError(e, 'NOT_FOUND')) return null;
    throw e;
  }
}

const contactRef = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('The contact: their email address, or their full name');

const nameOf = (c: Contact) =>
  [c.firstName, c.lastName].filter((x) => x !== null).join(' ') || (c.email ?? c.phone ?? c.id);

const label = (c: Contact) => (c.email === null ? nameOf(c) : `${nameOf(c)} (${c.email})`);

/** Finds one contact from an email, an id or a name. Explains when it's not clear who. */
/** An open task by id, or the one open task whose title contains the words. */
export function findOpenTask(ctx: Ctx, ref: string): { id: string; title: string } {
  const byId = ctx.db
    .prepare("SELECT id, title FROM tasks WHERE id = ? AND status = 'open'")
    .get(ref) as { id: string; title: string } | undefined;
  if (byId !== undefined) return byId;
  const all = ref
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2);
  // "the brochure task" means the task about the brochure.
  const named = all.filter((w) => !['the', 'task', 'to-do', 'todo', 'job'].includes(w));
  const words = named.length > 0 ? named : all;
  const open = ctx.db
    .prepare("SELECT id, title FROM tasks WHERE status = 'open' ORDER BY created_at")
    .all() as { id: string; title: string }[];
  const hits = open.filter((t) => {
    const title = t.title.toLowerCase();
    return words.length > 0 && words.every((w) => title.includes(w));
  });
  if (hits.length === 1 && hits[0] !== undefined) return hits[0];
  if (hits.length === 0) throw new SamError('NOT_FOUND', `No open task matches "${ref}"`);
  throw new SamError(
    'CONFLICT',
    `More than one open task matches "${ref}": ${hits.map((t) => `${t.title} (${t.id})`).join(', ')}`,
  );
}

export function resolveContact(ctx: Ctx, ref: string): Contact {
  const r = ref.trim();
  if (r.includes('@')) {
    const byEmail = findContactByEmail(ctx, r);
    if (byEmail === null) throw new SamError('NOT_FOUND', `No contact has the email ${r}`);
    return byEmail;
  }
  const byId = ctx.db.prepare('SELECT id FROM contacts WHERE id = ?').get(r) as
    { id: string } | undefined;
  if (byId !== undefined) return getContact(ctx, byId.id);
  const matches = listContacts(ctx, { search: r, limit: 6 }).items.filter((c) =>
    nameOf(c).toLowerCase().includes(r.toLowerCase()),
  );
  if (matches.length === 1 && matches[0] !== undefined) return matches[0];
  if (matches.length === 0) throw new SamError('NOT_FOUND', `No contact is called "${r}"`);
  throw new SamError(
    'CONFLICT',
    `More than one contact matches "${r}": ${matches.map(label).join('; ')}. Ask which one, or use the email.`,
  );
}

/**
 * The contact a task title names ("Call Ann Lee"), for when the AI forgot to say who it is
 * for. A full name wins; a first name alone must belong to just one contact, otherwise the
 * AI is told to ask which one is meant.
 */
export function contactNamedIn(ctx: Ctx, title: string): Contact | null {
  const words = new Set(title.match(/\p{Lu}[\p{L}'-]+/gu) ?? []);
  if (words.size === 0) return null;
  const rows = ctx.db
    .prepare(
      `SELECT id, first_name AS f, last_name AS l FROM contacts
       WHERE first_name IN (SELECT value FROM json_each(?)) LIMIT 20`,
    )
    .all(JSON.stringify([...words])) as { id: string; f: string; l: string | null }[];
  const lower = title.toLowerCase();
  const full = rows.filter((r) => r.l !== null && lower.includes(`${r.f} ${r.l}`.toLowerCase()));
  const pick = full.length > 0 ? full : rows;
  if (pick.length === 0) return null;
  const only = pick[0];
  if (pick.length === 1 && only !== undefined) return getContact(ctx, only.id);
  const people = pick.map((r) => getContact(ctx, r.id));
  throw new SamError(
    'CONFLICT',
    `"${title}" could mean ${people.map(label).join('; ')}. Ask which one, or use the email.`,
  );
}

/** A custom object by key, label or plural, e.g. "pet", "Pet" or "pets". */
function findObject(ctx: Ctx, ref: string) {
  const r = ref.trim().toLowerCase();
  const hit = listObjects(ctx).find(
    (o) => o.key === r || o.label.toLowerCase() === r || o.plural.toLowerCase() === r,
  );
  if (hit !== undefined) return hit;
  return getObject(ctx, ref);
}

/** A product by code or name: an exact match wins, else the one product whose name has the words. */
export function findProduct(ctx: Ctx, ref: string): Product | null {
  const r = ref.trim().toLowerCase();
  const all = listProducts(ctx);
  const exact = all.filter((p) => p.sku?.toLowerCase() === r || p.name.toLowerCase() === r);
  if (exact.length === 1 && exact[0] !== undefined) return exact[0];
  const hits = all.filter((p) => p.name.toLowerCase().includes(r));
  return hits.length === 1 && hits[0] !== undefined ? hits[0] : null;
}

const lineParams = {
  item: z.string().trim().min(1).max(200).describe('What is being sold: a product name, or words'),
  quantity: z.number().positive().max(100_000).optional(),
  price: z.number().nonnegative().max(1e9).optional().describe('Price for one, if not a product'),
};

/** One line for a quote or invoice, filled in from a product when the item names one. */
function oneLine(
  ctx: Ctx,
  p: { item: string; quantity?: number | undefined; price?: number | undefined },
  contactId: string,
) {
  const product = findProduct(ctx, p.item);
  if (product === null && p.price === undefined) {
    throw new SamError('VALIDATION', `"${p.item}" isn't a product; say its price`);
  }
  const quantity = p.quantity ?? 1;
  const currency = product?.currency ?? defaultCurrency(ctx);
  // Said without a price: the customer's own price list, else the product's usual price.
  const unitCents =
    p.price !== undefined || product === null
      ? Math.round((p.price ?? 0) * 100)
      : customerPrice(ctx, product, quantity, currency, { contactId }).unitPriceCents;
  if (unitCents === null) {
    throw new SamError('VALIDATION', `"${p.item}" has no price in ${currency}; say its price`);
  }
  return {
    line: {
      ...(product === null ? { name: p.item } : { productId: product.id }),
      quantity,
      ...(p.price === undefined ? {} : { unitPrice: p.price }),
    },
    currency,
    words: `${quantity === 1 ? '' : `${String(quantity)} × `}${product?.name ?? p.item} at ${formatMoney(unitCents, currency)}`,
  };
}

const contactView = (c: Contact) => ({
  name: nameOf(c),
  email: c.email,
  phone: c.phone,
  stage: c.lifecycleStage,
  source: c.source,
  added: c.createdAt.slice(0, 10),
});

const dayLater = (ctx: Ctx, days: number) =>
  new Date(ctx.now().getTime() + days * 86_400_000).toISOString();

/** The tools the AI can use. */
export function aiTools(): AiTool[] {
  return [
    define({
      name: 'find_contacts',
      description:
        'Search contacts by name, email or phone, and/or by lifecycle stage, and/or by owner (the team member who looks after them).',
      kind: 'read',
      params: z
        .object({
          search: z.string().trim().min(1).max(200).optional(),
          stage: z.enum(LIFECYCLE_STAGES).optional(),
          owner: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
      run: (ctx, p) => {
        const page = listContacts(ctx, {
          limit: 20,
          ...(p.search === undefined ? {} : { search: p.search }),
          ...(p.stage === undefined ? {} : { lifecycleStage: p.stage }),
          ...(p.owner === undefined ? {} : { ownerId: findTeamMember(ctx, p.owner).id }),
        });
        if (page.items.length === 0) {
          return {
            contacts: [],
            note: 'Nobody matches. Tell the user; do not add a contact unless they asked to add a new one.',
          };
        }
        return { contacts: page.items.map(contactView), more: page.nextCursor !== null };
      },
    }),
    define({
      name: 'get_contact',
      description:
        'Everything about one contact: details, notes, open tasks, deals, records and recent activity.',
      kind: 'read',
      params: z.object({ contact: contactRef }).strict(),
      run: (ctx, p) => {
        const c = resolveContact(ctx, p.contact);
        return {
          ...contactView(c),
          notes: listNotes(ctx, { contactId: c.id })
            .slice(0, 5)
            .map((n) => n.body.slice(0, 300)),
          records: contactRecords(ctx, c.id)
            .slice(0, 10)
            .map((r) => ({ kind: r.object, name: r.name, ...r.values })),
          openTasks: listTasks(ctx, { contactId: c.id, status: 'open', limit: 10 }).items.map(
            (t) => ({ title: t.title, due: t.dueAt?.slice(0, 10) ?? null }),
          ),
          deals: listDeals(ctx, { contactId: c.id, limit: 10 }).items.map((d) => ({
            name: d.name,
            amount: d.amountCents === null ? null : formatMoney(d.amountCents, d.currency),
          })),
          recentActivity: contactTimeline(ctx, c.id, { limit: 10 }).items.map((e) => ({
            what: e.type,
            when: e.occurredAt.slice(0, 16),
          })),
        };
      },
    }),
    define({
      name: 'list_tasks',
      description:
        'To-dos: open or done, only overdue ones, only for one contact, or about something (words in the title, e.g. "brochure"). With no contact it lists everyone\'s, so use it straight away for "show tasks".',
      kind: 'read',
      params: z
        .object({
          status: z.enum(['open', 'done']).optional(),
          overdue: z.boolean().optional(),
          contact: contactRef.optional(),
          about: z.string().trim().min(1).max(100).optional(),
        })
        .strict(),
      run: (ctx, p) => {
        let about = p.about?.toLowerCase();
        let contact: { id: string } | null = null;
        if (p.contact !== undefined) {
          try {
            contact = resolveContact(ctx, p.contact);
          } catch (error) {
            // Small models put the task's subject in "contact": match it in titles instead.
            if (!(error instanceof SamError) || error.code !== 'NOT_FOUND' || about !== undefined) {
              throw error;
            }
            about = p.contact.toLowerCase();
          }
        }
        const statuses: ('open' | 'done')[] =
          p.overdue === true
            ? ['open']
            : p.status !== undefined
              ? [p.status]
              : about === undefined
                ? ['open']
                : ['open', 'done'];
        const tasks = statuses.flatMap(
          (status) =>
            listTasks(ctx, {
              limit: about === undefined ? 20 : 500,
              status,
              ...(p.overdue === true ? { dueBefore: ctx.now().toISOString() } : {}),
              ...(contact === null ? {} : { contactId: contact.id }),
            }).items,
        );
        return {
          tasks: tasks
            .filter((t) => about === undefined || t.title.toLowerCase().includes(about))
            .slice(0, 20)
            .map((t) => ({
              id: t.id,
              title: t.title,
              due: t.dueAt?.slice(0, 10) ?? null,
              priority: t.priority,
              ...(statuses.length > 1 ? { done: t.status === 'done' } : {}),
            })),
        };
      },
    }),
    define({
      name: 'list_tickets',
      description: 'Support tickets that are waiting, most urgent first, with who sent them.',
      kind: 'read',
      params: z.object({ priority: z.enum(TICKET_PRIORITIES).optional() }).strict(),
      run: (ctx, p) => ({
        tickets: listTickets(ctx, {
          status: ['new', 'open', 'pending'],
          limit: 20,
          ...(p.priority === undefined ? {} : { priority: p.priority }),
        }).items.map((t) => ({
          number: t.number,
          subject: t.subject,
          status: t.status,
          priority: t.priority,
          from: t.contactId === null ? null : label(getContact(ctx, t.contactId)),
          due: t.resolutionDueAt,
        })),
      }),
    }),
    define({
      name: 'search_help',
      description:
        "Search the help articles and the business's own files (price lists, policies) for an answer, including its rules such as refunds, returns, delivery and opening hours. When the answer comes from a file, name the file.",
      kind: 'read',
      params: z.object({ query: z.string().trim().min(1).max(300) }).strict(),
      run: (ctx, p) => ({
        articles: searchArticles(ctx, p.query, { limit: 5 }).map((m) => ({
          title: m.article.title,
          snippet: m.snippet,
        })),
        // What an automation finds may be sent to a customer; the team may see everything.
        files: searchFiles(ctx, p.query, ctx.origin === undefined ? 'team' : 'customers', 3),
      }),
    }),
    define({
      name: 'money_owed',
      description:
        'Money customers owe: unpaid invoices by number (INV-1001), how much each still owes, and which are overdue. Use it for any question about an invoice. Say the amounts.',
      kind: 'read',
      params: z.object({}).strict(),
      run: (ctx) => ({
        totals: receivables(ctx).map((r) => ({
          open: formatMoney(r.openCents, r.currency),
          overdue: formatMoney(r.overdueCents, r.currency),
        })),
        invoices: listInvoices(ctx, { status: 'open' })
          .slice(0, 20)
          .map((i) => ({
            number: invoiceLabel(i),
            owed: formatMoney(i.balanceCents, i.currency),
            due: i.dueDate,
            overdue: i.overdue,
            contact: i.contactId === null ? null : nameOf(getContact(ctx, i.contactId)),
          })),
      }),
    }),

    define({
      name: 'exchange_rates',
      description:
        'The home currency, exchange rates, currencies missing a rate, and converting an amount between currencies (e.g. 250 EUR in GBP).',
      kind: 'read',
      params: z
        .object({
          amount: z.number().nonnegative().max(1e11).optional(),
          from: z
            .string()
            .regex(/^[A-Za-z]{3}$/)
            .optional(),
          to: z
            .string()
            .regex(/^[A-Za-z]{3}$/)
            .optional(),
        })
        .strict(),
      run: (ctx, p) => {
        const s = currencySetup(ctx);
        const from = (p.from ?? s.home).toUpperCase();
        const to = (p.to ?? s.home).toUpperCase();
        const cents =
          p.amount === undefined ? null : convertCents(ctx, Math.round(p.amount * 100), from, to);
        return {
          home: s.home,
          rates: s.rates.map(
            (r) => `1 ${s.home} = ${String(r.rate)} ${r.currency} (from ${r.day})`,
          ),
          missing: s.missing,
          ...(p.amount === undefined
            ? {}
            : {
                converted:
                  cents === null
                    ? `No exchange rate between ${from} and ${to}`
                    : `${formatMoney(Math.round(p.amount * 100), from)} = ${formatMoney(cents, to)}`,
              }),
        };
      },
    }),
    define({
      name: 'next_steps',
      description:
        'What to do next for one contact the user named: overdue to-dos, waiting tickets, unpaid invoices, unanswered quotes.',
      kind: 'read',
      params: z.object({ contact: contactRef }).strict(),
      run: (ctx, p) => {
        const c = resolveContact(ctx, p.contact);
        return {
          contact: label(c),
          steps: nextBestActions(ctx, c.id).map((s) => ({ do: s.action, why: s.why })),
        };
      },
    }),
    define({
      name: 'recurring_revenue',
      description: 'Subscriptions (recurring invoices): monthly recurring revenue and who pays it.',
      kind: 'read',
      params: z.object({}).strict(),
      run: (ctx) => ({
        monthly: recurringRevenue(ctx).map(
          (r) => `${formatMoney(r.monthlyCents, r.currency)} a month from ${String(r.count)}`,
        ),
        subscriptions: listRecurringInvoices(ctx, { status: 'active' })
          .slice(0, 20)
          .map((s) => ({
            name: s.name,
            contact: nameOf(getContact(ctx, s.contactId)),
            price: s.description,
            next: s.nextDate,
          })),
      }),
    }),

    define({
      name: 'business_numbers',
      description:
        'Numbers about the business. With no "count": the overview (new contacts, sign-ups, deals won, money in, owed, support, email open rate). ' +
        'With "count" (contacts, deals, tickets, invoices, payments, events, messages, bookings) and optional "by" (e.g. source, stage, status, month): a report.',
      kind: 'read',
      params: z
        .object({
          count: z.enum(REPORT_OBJECTS).optional(),
          by: z.string().min(1).max(40).optional(),
          period: z.enum(PERIODS).optional(),
        })
        .strict(),
      run: (ctx, p) => {
        if (p.count === undefined) {
          const o = overview(ctx, p.period === undefined ? {} : { period: p.period });
          return {
            period: o.period.label,
            numbers: o.kpis.map((k) =>
              k.change === null
                ? `${k.label}: ${k.text}`
                : `${k.label}: ${k.text} (${k.change > 0 ? '+' : ''}${String(k.change)}% on the period before)`,
            ),
          };
        }
        const r = runReport(ctx, {
          object: p.count,
          ...(p.by === undefined ? {} : { groupBy: p.by }),
          ...(p.period === undefined ? {} : { period: p.period }),
        });
        return {
          report: r.title,
          period: r.period.label,
          total: r.totalText,
          rows: r.rows.map((x) => `${x.key}: ${x.text}`),
        };
      },
    }),
    define({
      name: 'hot_leads',
      description:
        'The leads with the highest lead score (most interested), and why. To list who the leads are, use find_contacts with stage "lead".',
      kind: 'read',
      params: z.object({ limit: z.number().int().min(1).max(25).optional() }).strict(),
      run: (ctx, p) => {
        const hot = hottestLeads(ctx, { limit: p.limit ?? 10 });
        if (hot.length === 0) {
          return {
            leads: [],
            note: 'No lead has a score yet. To list the leads, use find_contacts {"stage": "lead"}.',
          };
        }
        return hot.map((h) => ({
          contact: h.email === null ? h.name : `${h.name} (${h.email})`,
          score: h.score,
          why: h.breakdown.map((b) => `${b.rule} ${b.points > 0 ? '+' : ''}${String(b.points)}`),
        }));
      },
    }),
    define({
      name: 'sales_forecast',
      description:
        'Expected money for the coming months from subscriptions, won deals and open deals (weighted by stage).',
      kind: 'read',
      params: z.object({ months: z.number().int().min(1).max(12).optional() }).strict(),
      run: (ctx, p) => {
        const f = forecast(ctx, { months: p.months ?? 3 });
        const m = (c: number) => formatMoney(c, f.currency);
        return {
          months: f.months.map(
            (x) =>
              `${x.month}: ${x.expected} expected (${m(x.recurringCents)} subscriptions, ${m(x.wonCents)} won, ${m(x.weightedCents)} likely from ${String(x.openDeals)} open deals)`,
          ),
          overdueDeals: `${String(f.overdue.deals)} open deals are past their close date (${m(f.overdue.bestCaseCents)})`,
          total: m(f.totalExpectedCents),
          ...(f.otherCurrency === 0
            ? {}
            : { leftOut: `${String(f.otherCurrency)} in currencies with no exchange rate` }),
        };
      },
    }),
    define({
      name: 'marketing_results',
      description:
        'Which marketing brought in leads and money: by source and campaign (Instagram, email, website...).',
      kind: 'read',
      params: z
        .object({
          period: z.enum(PERIODS).optional(),
          model: z.enum(ATTRIBUTION_MODELS).optional(),
        })
        .strict(),
      run: (ctx, p) => {
        const a = attributeRevenue(ctx, {
          ...(p.period === undefined ? {} : { period: p.period }),
          ...(p.model === undefined ? {} : { model: p.model }),
        });
        return {
          period: a.period.label,
          credit: `${a.model} touch`,
          rows: a.rows
            .slice(0, 15)
            .map(
              (r) =>
                `${r.source}${r.campaign === '' ? '' : ` / ${r.campaign}`}: ${r.revenue}, ${String(r.leads)} new leads`,
            ),
        };
      },
    }),
    define({
      name: 'find_records',
      description:
        "The business's own kinds of record (e.g. pets, cars, properties): list them, or find ones by name or for a contact.",
      kind: 'read',
      params: z
        .object({
          kind: z.string().trim().min(1).max(60).optional(),
          search: z.string().trim().min(1).max(100).optional(),
          contact: contactRef.optional(),
        })
        .strict(),
      run: (ctx, p) => {
        const view = (r: {
          id: string;
          object: string;
          name: string;
          values: Record<string, unknown>;
        }) => ({
          kind: r.object,
          name: r.name,
          ...r.values,
          ...Object.fromEntries(
            relatedRecords(ctx, r.id)
              .filter((x) => x.records.length > 0)
              .map((x) => [x.label, x.records.map((o) => o.name)]),
          ),
        });
        if (p.contact !== undefined && p.kind === undefined) {
          return contactRecords(ctx, resolveContact(ctx, p.contact).id).map(view);
        }
        if (p.kind === undefined) {
          return {
            kinds: listObjects(ctx).map((o) => ({
              kind: o.key,
              name: o.plural,
              fields: o.fields.map((f) => f.key),
            })),
          };
        }
        const kind = p.kind;
        const o = listObjects(ctx).some((x) =>
          [x.key, x.label.toLowerCase(), x.plural.toLowerCase()].includes(kind.toLowerCase()),
        )
          ? findObject(ctx, kind)
          : null;
        if (o === null) {
          return {
            records: [],
            note: `There is no kind of record called "${kind}". For the user's own jobs ("did I order…?") use list_tasks; for products, quotes and invoices use money_owed or ask.`,
          };
        }
        return listRecords(ctx, o.key, {
          limit: 20,
          ...(p.search === undefined ? {} : { search: p.search }),
          ...(p.contact === undefined ? {} : { contactId: resolveContact(ctx, p.contact).id }),
        }).items.map(view);
      },
    }),
    define({
      name: 'create_record',
      description:
        "Add one of the business's own kinds of record (e.g. a pet or a car), with its details, for a contact.",
      kind: 'write',
      params: z
        .object({
          kind: z.string().trim().min(1).max(60),
          name: z.string().trim().min(1).max(200),
          contact: contactRef.optional(),
          details: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .describe('Field values, by field name'),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const o = findObject(ctx, p.kind);
        const c = p.contact === undefined ? null : resolveContact(ctx, p.contact);
        const input = {
          name: p.name,
          values: p.details ?? {},
          ...(c === null ? {} : { contactId: c.id }),
        };
        // Checks the details now, so the person never approves something that would fail.
        checkFieldValues(o.fields, {}, input.values, `${o.label.toLowerCase()} details`, '');
        const details = Object.entries(p.details ?? {})
          .map(([k, v]) => `${k} ${String(v)}`)
          .join(', ');
        return {
          summary: `Add ${o.label.toLowerCase()} “${p.name}”${c === null ? '' : ` for ${nameOf(c)}`}${details === '' ? '' : ` (${details})`}`,
          apply: (x) => createRecord(x, o.key, input).id,
        };
      },
    }),

    define({
      name: 'create_contact',
      description: 'Add a new contact (needs a name or an email).',
      kind: 'write',
      params: z
        .object({
          email: z.email().optional(),
          firstName: z.string().trim().min(1).max(100).optional(),
          lastName: z.string().trim().min(1).max(100).optional(),
          phone: z.string().trim().min(3).max(40).optional(),
          stage: z.enum(LIFECYCLE_STAGES).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        if (p.email === undefined && p.phone === undefined && p.firstName === undefined) {
          throw new SamError('VALIDATION', 'Give at least a name, an email or a phone number');
        }
        if (p.email !== undefined && findContactByEmail(ctx, p.email) !== null) {
          throw new SamError('CONFLICT', `${p.email} is already a contact`);
        }
        const who = [p.firstName, p.lastName].filter((x) => x !== undefined).join(' ');
        return {
          summary: `Add contact ${[who, p.email].filter((x) => x !== undefined && x !== '').join(', ')}`,
          apply: (c) =>
            createContact(c, {
              source: 'assistant',
              ...(p.email === undefined ? {} : { email: p.email }),
              ...(p.firstName === undefined ? {} : { firstName: p.firstName }),
              ...(p.lastName === undefined ? {} : { lastName: p.lastName }),
              ...(p.phone === undefined ? {} : { phone: p.phone }),
              ...(p.stage === undefined ? {} : { lifecycleStage: p.stage }),
            }).id,
        };
      },
    }),
    define({
      name: 'update_contact',
      description:
        "Change a contact's name, phone, lifecycle stage or owner (a team member's name, who then looks after them).",
      kind: 'write',
      params: z
        .object({
          contact: contactRef,
          firstName: z.string().trim().min(1).max(100).optional(),
          lastName: z.string().trim().min(1).max(100).optional(),
          phone: z.string().trim().min(3).max(40).optional(),
          stage: z.enum(LIFECYCLE_STAGES).optional(),
          owner: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = resolveContact(ctx, p.contact);
        const owner = p.owner === undefined ? undefined : findTeamMember(ctx, p.owner);
        const changes = Object.entries({
          'first name': p.firstName,
          'last name': p.lastName,
          phone: p.phone,
          stage: p.stage,
          owner: owner?.name,
        }).filter(([, v]) => v !== undefined);
        if (changes.length === 0) throw new SamError('VALIDATION', 'Say what to change');
        return {
          summary: `Update ${label(c)}: ${changes.map(([k, v]) => `${k} to ${String(v)}`).join(', ')}`,
          apply: (x) =>
            updateContact(x, c.id, {
              ...(p.firstName === undefined ? {} : { firstName: p.firstName }),
              ...(p.lastName === undefined ? {} : { lastName: p.lastName }),
              ...(p.phone === undefined ? {} : { phone: p.phone }),
              ...(p.stage === undefined ? {} : { lifecycleStage: p.stage }),
              ...(owner === undefined ? {} : { ownerId: owner.id }),
            }).id,
        };
      },
    }),
    define({
      name: 'create_task',
      description:
        "Add a to-do or reminder. Most are the business's own jobs (e.g. fix the till) and have no contact; give contact only when the user names a customer.",
      kind: 'write',
      params: z
        .object({
          title: z.string().trim().min(1).max(200),
          contact: contactRef.optional(),
          dueInDays: z.number().int().min(0).max(365).optional(),
          priority: z.enum(TASK_PRIORITIES).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c =
          p.contact === undefined ? contactNamedIn(ctx, p.title) : resolveContact(ctx, p.contact);
        const due = p.dueInDays === undefined ? null : dayLater(ctx, p.dueInDays);
        return {
          summary:
            `Create task “${p.title}”` +
            (c === null ? '' : ` for ${label(c)}`) +
            (p.dueInDays === undefined
              ? ''
              : p.dueInDays === 0
                ? ', due today'
                : `, due in ${String(p.dueInDays)} day${p.dueInDays === 1 ? '' : 's'}`),
          apply: (x) =>
            createTask(x, {
              title: p.title,
              ...(c === null ? {} : { contactId: c.id }),
              ...(due === null ? {} : { dueAt: due, remindAt: due }),
              ...(p.priority === undefined ? {} : { priority: p.priority }),
            }).id,
        };
      },
    }),
    define({
      name: 'complete_task',
      description:
        'Mark an open to-do as done. task is its id from list_tasks, or words from its title.',
      kind: 'write',
      params: z.object({ task: z.string().trim().min(1).max(200) }).strict(),
      run: (ctx, p): PreparedWrite => {
        const t = findOpenTask(ctx, p.task);
        return {
          summary: `Mark task “${t.title}” as done`,
          apply: (x) => setTaskDone(x, t.id, true).id,
        };
      },
    }),
    define({
      name: 'add_note',
      description: 'Save a note on a contact.',
      kind: 'write',
      params: z.object({ contact: contactRef, text: z.string().trim().min(1).max(5000) }).strict(),
      run: (ctx, p): PreparedWrite => {
        const c = resolveContact(ctx, p.contact);
        return {
          summary: `Add a note to ${label(c)}: “${p.text.length > 80 ? `${p.text.slice(0, 77)}...` : p.text}”`,
          apply: (x) => addNote(x, { body: p.text, contactId: c.id }).id,
        };
      },
    }),
    define({
      name: 'log_call',
      description:
        'Record a call or meeting the user already had with a contact, and how it went. "I called Ann, no answer" -> {"contact": "Ann", "outcome": "no answer"}. Only when the user says they called or met someone: a note is add_note and a customer\'s problem is create_ticket, even when the user says "log".',
      kind: 'write',
      params: z
        .object({
          contact: contactRef,
          kind: z.enum(LOG_KINDS).optional(),
          outcome: z.enum([...CALL_OUTCOMES, ...MEETING_OUTCOMES]).optional(),
          notes: z.string().trim().max(5000).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = resolveContact(ctx, p.contact);
        const kind =
          p.kind ??
          ((MEETING_OUTCOMES as readonly string[]).includes(p.outcome ?? '') ? 'meeting' : 'call');
        const outcomes: readonly string[] = kind === 'call' ? CALL_OUTCOMES : MEETING_OUTCOMES;
        const outcome =
          p.outcome !== undefined && outcomes.includes(p.outcome)
            ? p.outcome
            : kind === 'call'
              ? 'connected'
              : 'completed';
        const notes = p.notes === undefined || p.notes === '' ? null : p.notes;
        return {
          summary: `Log a ${kind} with ${label(c)}: ${outcome}${notes === null ? '' : ` (“${notes.slice(0, 80)}”)`}`,
          apply: (x) =>
            logActivity(x, {
              contactId: c.id,
              kind,
              outcome,
              ...(notes === null ? {} : { notes }),
            }).id,
        };
      },
    }),
    define({
      name: 'create_deal',
      description: 'Open a sales deal, optionally for a contact with an amount.',
      kind: 'write',
      params: z
        .object({
          name: z.string().trim().min(1).max(200),
          contact: contactRef.optional(),
          amount: z.number().nonnegative().max(1e11).optional(),
          currency: z
            .string()
            .regex(/^[A-Za-z]{3}$/)
            .optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = p.contact === undefined ? null : dealContact(ctx, p.name, p.contact);
        const amount = p.amount === undefined ? undefined : Math.round(p.amount * 100) / 100;
        return {
          summary:
            `Open deal “${p.name}”` +
            (c === null ? '' : ` for ${label(c)}`) +
            (amount === undefined
              ? ''
              : ` worth ${formatMoney(Math.round(amount * 100), (p.currency ?? 'USD').toUpperCase())}`),
          apply: (x) =>
            createDeal(x, {
              name: p.name,
              ...(c === null
                ? {}
                : { contactId: c.id, ...(c.companyId === null ? {} : { companyId: c.companyId }) }),
              ...(amount === undefined ? {} : { amount }),
              ...(p.currency === undefined ? {} : { currency: p.currency.toUpperCase() }),
            }).id,
        };
      },
    }),
    define({
      name: 'create_ticket',
      description:
        'Open a support ticket (a customer\'s problem, complaint or support request), optionally for a contact. Set priority to the word the user says ("low priority" is "low"); leave it out if they say none.',
      kind: 'write',
      params: z
        .object({
          subject: z.string().trim().min(1).max(300),
          contact: contactRef.optional(),
          priority: z.enum(TICKET_PRIORITIES).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = p.contact === undefined ? null : resolveContact(ctx, p.contact);
        return {
          summary:
            `Open ticket “${p.subject}”` +
            (c === null ? '' : ` for ${label(c)}`) +
            (p.priority === undefined ? '' : ` (${p.priority})`),
          apply: (x) =>
            createTicket(x, {
              subject: p.subject,
              channel: 'manual',
              ...(c === null ? {} : { contactId: c.id }),
              ...(p.priority === undefined ? {} : { priority: p.priority }),
            }).id,
        };
      },
    }),
    define({
      name: 'create_product',
      description:
        'Add an item to the price list (only when the user says they sell a new item or asks to add a product). A sale, deal or opportunity is create_deal, not a product.',
      kind: 'write',
      params: z
        .object({
          name: z.string().trim().min(1).max(200),
          price: z.number().nonnegative().max(1e9),
          taxPercent: z.number().min(0).max(100).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => ({
        summary:
          `Add product “${p.name}” at ${formatMoney(Math.round(p.price * 100), defaultCurrency(ctx))}` +
          (p.taxPercent === undefined ? '' : ` plus ${String(p.taxPercent)}% tax`),
        apply: (x) =>
          createProduct(x, {
            name: p.name,
            unitPrice: p.price,
            ...(p.taxPercent === undefined ? {} : { taxPercent: p.taxPercent }),
          }).id,
      }),
    }),
    define({
      name: 'create_quote',
      description:
        'Write a draft quote (estimate) for a contact. It is not sent; the user sends it from the Quotes screen.',
      kind: 'write',
      params: z
        .object({
          contact: contactRef,
          title: z.string().trim().min(1).max(200).optional(),
          ...lineParams,
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = resolveContact(ctx, p.contact);
        const l = oneLine(ctx, p, c.id);
        const title = p.title ?? p.item;
        return {
          summary: `Draft quote “${title}” for ${label(c)}: ${l.words}`,
          apply: (x) =>
            createQuote(x, { title, contactId: c.id, currency: l.currency, lines: [l.line] }).id,
        };
      },
    }),
    define({
      name: 'create_invoice',
      description:
        'Write a draft invoice for a contact. It is not sent; the user issues and sends it from the Money screen.',
      kind: 'write',
      params: z
        .object({
          contact: contactRef,
          ...lineParams,
          dueInDays: z.number().int().min(0).max(365).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const c = resolveContact(ctx, p.contact);
        const l = oneLine(ctx, p, c.id);
        return {
          summary:
            `Draft invoice for ${label(c)}: ${l.words}` +
            (p.dueInDays === undefined
              ? ''
              : `, due ${String(p.dueInDays)} days after it is issued`),
          apply: (x) =>
            createInvoice(x, {
              contactId: c.id,
              currency: l.currency,
              lines: [l.line],
              ...(p.dueInDays === undefined ? {} : { dueDays: p.dueInDays }),
            }).id,
        };
      },
    }),
    define({
      name: 'create_list',
      description:
        "Save a list of contacts (people) at one lifecycle stage (e.g. all customers), for emails and automations. Never for jobs: a job for the user's list is create_task. Make it straight away without looking anyone up: a list may start empty and fills as people reach the stage.",
      kind: 'write',
      params: z
        .object({ name: z.string().trim().min(1).max(100), stage: z.enum(LIFECYCLE_STAGES) })
        .strict(),
      run: (_ctx, p): PreparedWrite => ({
        summary: `Save list “${p.name}”: everyone at stage ${p.stage}`,
        apply: (x) =>
          createSegment(x, {
            name: p.name,
            filter: { all: [{ field: 'lifecycleStage', op: 'eq', value: p.stage }] },
          }).id,
      }),
    }),
    define({
      name: 'draft_email',
      description:
        'Write a marketing email (newsletter, offer, announcement, follow-up) and save it as a draft in Marketing; it is never sent from here. ' +
        'You write subject and body yourself: short, friendly, plain sentences, under 150 words, greeting "Hi {{firstName | there}},", signed with the business name. ' +
        'Use only facts the user gave: no made-up prices, dates, links, codes or phone numbers, and no placeholders like [Name].',
      kind: 'write',
      params: z
        .object({
          subject: z.string().trim().min(1).max(150),
          body: z.string().trim().min(1).max(5000),
        })
        .strict(),
      run: (_ctx, p): PreparedWrite => {
        if (/[\r\n]/.test(p.subject)) {
          throw new SamError('VALIDATION', 'The subject must be one line');
        }
        const words = p.body.split(/\s+/).length;
        return {
          summary: `Save email draft “${p.subject}” (${String(words)} words) in Marketing; it is not sent`,
          apply: (x) =>
            createTemplate(x, {
              name: freeName(x, `Draft: ${p.subject}`.slice(0, 90)),
              subject: p.subject,
              body: p.body,
              kind: 'marketing',
            }).id,
        };
      },
    }),
    define({
      name: 'draft_social_post',
      description:
        'Write a social media post and plan it on the Marketing calendar (SAM never posts it; the user does). ' +
        `channel is one of ${SOCIAL_CHANNELS.join(', ')}. Write the text yourself: friendly and plain, up to three hashtags at the end, ` +
        'no made-up prices, dates, links or codes. inDays is when to post it (default tomorrow).',
      kind: 'write',
      params: z
        .object({
          channel: z.enum(SOCIAL_CHANNELS),
          text: z.string().trim().min(1).max(3000),
          inDays: z.number().int().min(0).max(365).optional(),
        })
        .strict(),
      run: (ctx, p): PreparedWrite => {
        const limit = POST_LIMITS[p.channel];
        if (p.text.length > limit) {
          throw new SamError(
            'VALIDATION',
            `A ${p.channel} post can be at most ${String(limit)} characters; this one has ${String(p.text.length)}. Write it shorter.`,
          );
        }
        const day = dayLater(ctx, p.inDays ?? 1).slice(0, 10);
        return {
          summary: `Plan a ${p.channel} post for ${day}: “${p.text.length > 80 ? `${p.text.slice(0, 77)}...` : p.text}”`,
          apply: (x) =>
            createSocialPost(x, {
              channel: p.channel,
              text: p.text,
              plannedFor: `${day}T09:00:00Z`,
            }).id,
        };
      },
    }),
  ];
}

/** Most characters each network takes in one post. */
const POST_LIMITS: Record<(typeof SOCIAL_CHANNELS)[number], number> = {
  facebook: 2000,
  instagram: 2000,
  linkedin: 2000,
  x: 280,
  tiktok: 2000,
  google: 1500,
  bluesky: 300,
  mastodon: 500,
};

/** A template name not yet taken: "Draft: Spring sale", then "Draft: Spring sale (2)". */
function freeName(ctx: Ctx, name: string): string {
  const taken = (n: string) =>
    ctx.db.prepare('SELECT 1 FROM email_templates WHERE name = ?').get(n) !== undefined;
  let candidate = name;
  for (let i = 2; taken(candidate); i++) candidate = `${name} (${String(i)})`;
  return candidate;
}

/** Checks a tool's arguments; errors read well enough for the AI to fix its request. */
/** Placeholder values small models put in fields they should have left out. */
const BLANKS = new Set(['', 'none', 'null', 'n/a', 'undefined']);

/**
 * Checks a model's arguments against the tool. Fields left blank or filled with a
 * placeholder ("None", "") are treated as left out, so they can't fail a search or name
 * a contact called "None".
 */
export function checkToolArgs(tool: AiTool, args: unknown): unknown {
  const cleaned =
    typeof args === 'object' && args !== null && !Array.isArray(args)
      ? Object.fromEntries(
          Object.entries(args).filter(
            ([, v]) => !(typeof v === 'string' && BLANKS.has(v.trim().toLowerCase())),
          ),
        )
      : args;
  return parseInput(tool.params, cleaned, `${tool.name} request`);
}

/** Limits SAM checks itself (`checkToolArgs`): the AI would only read them, every time. */
const CHECKED_HERE = new Set([
  '$schema',
  'additionalProperties',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
]);

/** A schema without those limits; the names of a tool's own fields are never touched. */
function withoutLimits(value: unknown, names = false): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutLimits(v));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k, v]) => names || !CHECKED_HERE.has(k) || typeof v === 'object')
      .map(([k, v]) => [k, withoutLimits(v, !names && k === 'properties')]),
  );
}

/** The tools in the format AI models read (JSON Schema). */
export function toolSpecs(tools: AiTool[]) {
  return tools.map((t) => {
    const parameters = z.toJSONSchema(t.params, { io: 'input' }) as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const all = Object.keys(parameters.properties ?? {});
    const needed = parameters.required ?? [];
    // Small models tend to ask for every field; say plainly which ones can be left out.
    const optional =
      all.length === needed.length
        ? ''
        : t.kind === 'read'
          ? ' Leave out filters the user did not ask for.'
          : needed.length === 0
            ? ' Every field is optional.'
            : ` Needed: ${needed.join(', ')}. Leave out the rest unless the user gave them.`;
    return {
      name: t.name,
      description:
        t.kind === 'write'
          ? `${t.description}${optional} (needs the user's OK)`
          : `${t.description}${optional}`,
      parameters: withoutLimits(parameters) as Record<string, unknown>,
    };
  });
}

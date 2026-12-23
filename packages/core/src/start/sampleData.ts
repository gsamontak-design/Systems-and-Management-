import { SamError } from '../errors.js';
import { addNote, createTask } from '../crm/activities.js';
import { createCompany } from '../crm/companies.js';
import { createContact, type LifecycleStage } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { createDeal, moveDeal } from '../crm/deals.js';
import { eraseHistory } from '../crm/history.js';
import { ensureDefaultPipeline } from '../crm/pipelines.js';
import { recordEvent } from '../events/events.js';
import { createInvoice, issueInvoice, recordPayment } from '../revenue/invoices.js';
import { createProduct } from '../revenue/products.js';
import { createQuote } from '../revenue/quotes.js';
import { createTicket } from '../service/tickets.js';
import { audit } from '../team/audit.js';
import { SAMPLE_DOMAIN } from './sampleContact.js';

/**
 * Made-up customers, deals, invoices and tickets, so a new business can see SAM full before
 * adding its own. Each says "(sample)" in its name, their email addresses can never reach
 * anyone (.invalid is reserved for that), nothing is ever sent to them (see channels/consent.ts) and
 * no automation or outside app hears about them (see events/events.ts). What was made is listed in
 * sample_records, and removing takes away exactly those records.
 */
const DAY_MS = 86_400_000;

type Kind = 'contact' | 'company' | 'deal' | 'task' | 'ticket' | 'quote' | 'invoice' | 'product';
/** In the order they are removed: what hangs on something goes before it. */
const TABLES: [Kind, string][] = [
  ['invoice', 'invoices'],
  ['quote', 'quotes'],
  ['ticket', 'tickets'],
  ['task', 'tasks'],
  ['deal', 'deals'],
  ['contact', 'contacts'],
  ['company', 'companies'],
  ['product', 'products'],
];

const idsOf = (ctx: Ctx, kind: Kind): string[] =>
  ctx.db
    .prepare('SELECT record_id FROM sample_records WHERE kind = ?')
    .pluck()
    .all(kind) as string[];

export interface SampleStatus {
  /** How many sample records there are now. */
  records: number;
  /** False once the business has customers of its own, so nobody mixes the two by accident. */
  canAdd: boolean;
}

export function sampleStatus(ctx: Ctx): SampleStatus {
  const count = (sql: string) => ctx.db.prepare(sql).pluck().get() as number;
  const records = count('SELECT count(*) FROM sample_records');
  return {
    records,
    canAdd: records === 0 && count('SELECT count(*) FROM (SELECT 1 FROM contacts LIMIT 20)') < 20,
  };
}

const PEOPLE: [string, string, LifecycleStage, number][] = [
  ['Maya', 'Okafor', 'customer', 0],
  ['Tom', 'Reyes', 'customer', 1],
  ['Elena', 'Rossi', 'opportunity', 2],
  ['Jonas', 'Berg', 'sales_qualified', 0],
  ['Priya', 'Nair', 'lead', 1],
  ['Lucas', 'Martin', 'lead', 2],
  ['Hana', 'Sato', 'subscriber', 0],
  ['Omar', 'Haddad', 'marketing_qualified', 1],
];

export function addSampleData(ctx: Ctx): SampleStatus {
  const status = sampleStatus(ctx);
  if (status.records > 0) throw new SamError('CONFLICT', 'The sample data is already there');
  if (!status.canAdd) {
    throw new SamError(
      'CONFLICT',
      'Sample data is for an empty SAM, and you already have customers in yours',
    );
  }
  const start = ctx.now().getTime();
  /** The same workspace, some days ago, so lists and charts have a past. */
  const ago = (days: number): Ctx => ({ ...ctx, now: () => new Date(start - days * DAY_MS) });
  const day = (days: number) => new Date(start + days * DAY_MS).toISOString().slice(0, 10);
  const keep = ctx.db.prepare('INSERT INTO sample_records (kind, record_id) VALUES (?, ?)');
  const made = (kind: Kind, record: { id: string }): string => {
    keep.run(kind, record.id);
    return record.id;
  };
  // Real quotes, invoices and tickets start at 1001, so sample ones never use up a number.
  const renumber = (table: 'invoices' | 'quotes' | 'tickets', id: string, n: number) =>
    ctx.db.prepare(`UPDATE ${table} SET number = ? WHERE id = ?`).run(n, id);

  ctx.db.transaction(() => {
    const companies = ['Harbour Cafe', 'Northside Studio', 'Rossi & Sons'].map((name) =>
      made('company', createCompany(ago(60), { name: `${name} (sample)` })),
    );
    const people = PEOPLE.map(([firstName, lastName, lifecycleStage, company], i) =>
      made(
        'contact',
        createContact(
          ago(55 - i * 6),
          {
            firstName,
            lastName: `${lastName} (sample)`,
            email: `${firstName.toLowerCase()}@${SAMPLE_DOMAIN}`,
            companyId: companies[company] ?? null,
            lifecycleStage,
            source: 'Sample data',
            ownerId: null,
          },
          { arrival: true },
        ),
      ),
    );
    const person = (i: number) => people[i] ?? '';
    const products = (
      [
        ['Starter package', 250],
        ['Monthly care plan', 90],
      ] as const
    ).map(([name, unitPrice]) =>
      made('product', createProduct(ctx, { name: `${name} (sample)`, unitPrice })),
    );

    const stages = ensureDefaultPipeline(ctx).stages;
    const open = stages.filter((s) => s.outcome === 'open');
    const won = stages.find((s) => s.outcome === 'won');
    const deal = (name: string, amount: number, who: number, stage: number, days: number) =>
      made(
        'deal',
        createDeal(ago(days), {
          name: `${name} (sample)`,
          amount,
          contactId: person(who),
          stageId: open[Math.min(stage, open.length - 1)]?.id,
          closeDate: day(20 - who),
        }),
      );
    deal('Shop refit', 4200, 2, 2, 24);
    deal('New website', 1800, 3, 1, 12);
    deal('Spring event', 950, 4, 0, 4);
    const care = deal('Care plan', 1080, 1, 1, 30);
    if (won !== undefined) moveDeal(ago(9), care, won.id);

    const invoice = (who: number, days: number, n: number, quantity: number) => {
      const inv = createInvoice(ago(days), {
        contactId: person(who),
        dueDays: 14,
        lines: [{ productId: products[0] ?? '', quantity }],
      });
      renumber('invoices', made('invoice', inv), n);
      return issueInvoice(ago(days), inv.id);
    };
    const paid = invoice(0, 40, 1, 2);
    recordPayment(ago(31), paid.id, { amount: paid.totalCents / 100, method: 'bank_transfer' });
    invoice(1, 26, 2, 1);
    invoice(0, 5, 3, 1);
    const quote = createQuote(ago(3), {
      title: 'Shop refit (sample)',
      contactId: person(2),
      lines: [{ productId: products[0] ?? '', quantity: 4 }],
    });
    renumber('quotes', made('quote', quote), 1);

    const ticket = (who: number, n: number, days: number, subject: string, body: string) => {
      const t = createTicket(ago(days), {
        subject: `${subject} (sample)`,
        body,
        contactId: person(who),
        channel: 'email',
      });
      renumber('tickets', made('ticket', t), n);
    };
    ticket(0, 1, 0.1, 'Can I change my delivery day?', 'Hi, could you come on Friday instead?');
    ticket(1, 2, 2, 'The booking page is confusing', 'I was not sure if my booking went through.');

    made(
      'task',
      createTask(ago(1), {
        title: 'Call Priya back (sample)',
        contactId: person(4),
        dueAt: `${day(0)}T09:00:00.000Z`,
      }),
    );
    made(
      'task',
      createTask(ago(1), { title: 'Send Elena the drawings (sample)', contactId: person(2) }),
    );
    addNote(ago(6), { body: 'Prefers a call in the morning.', contactId: person(2) });
    for (const [who, days] of [
      [4, 3],
      [5, 2],
      [7, 1],
      [4, 1],
    ] as const) {
      recordEvent(ago(days), {
        type: 'page.viewed',
        contactId: person(who),
        source: 'tracking',
        properties: { url: 'https://www.sample.invalid/prices', title: 'Prices' },
      });
    }
    audit(ctx, { action: 'sample_data.added', summary: 'Added sample data to look around' });
  })();
  return sampleStatus(ctx);
}

/**
 * Takes the sample records away. Real records are never touched: one that was linked to a
 * sample customer stays, without the link, and a sample contact that was given a real email
 * address stays as the business's own.
 */
export function removeSampleData(ctx: Ctx): SampleStatus {
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `DELETE FROM sample_records WHERE kind = 'contact' AND record_id IN
           (SELECT id FROM contacts WHERE email IS NOT NULL AND email NOT LIKE '%@${SAMPLE_DOMAIN}')`,
      )
      .run();
    // Made from a sample one: an invoice from a quote, its credit notes and sales orders.
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO sample_records (kind, record_id) SELECT 'invoice', id FROM invoices
         WHERE quote_id IN (SELECT record_id FROM sample_records WHERE kind = 'quote')`,
      )
      .run();
    for (const id of idsOf(ctx, 'invoice')) {
      ctx.db.prepare('DELETE FROM credit_notes WHERE invoice_id = ?').run(id);
    }
    for (const id of idsOf(ctx, 'quote')) {
      ctx.db.prepare('DELETE FROM sales_orders WHERE quote_id = ?').run(id);
    }
    // What happened with them goes too, so no report or chart counts it later.
    ctx.db
      .prepare(
        `DELETE FROM events WHERE contact_id IN (SELECT record_id FROM sample_records)
           OR ((company_id IN (SELECT record_id FROM sample_records)
             OR deal_id IN (SELECT record_id FROM sample_records)) AND contact_id IS NULL)`,
      )
      .run();
    for (const kind of ['contact', 'company', 'deal'] as const) {
      for (const id of idsOf(ctx, kind)) eraseHistory(ctx, kind, id);
    }
    for (const [kind, table] of TABLES) {
      ctx.db
        .prepare(
          `DELETE FROM ${table} WHERE id IN (SELECT record_id FROM sample_records WHERE kind = ?)`,
        )
        .run(kind);
    }
    ctx.db.prepare('DELETE FROM sample_records').run();
    audit(ctx, { action: 'sample_data.removed', summary: 'Removed the sample data' });
  })();
  return sampleStatus(ctx);
}

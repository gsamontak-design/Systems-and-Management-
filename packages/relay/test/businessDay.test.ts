import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addNote,
  applyChanges,
  askAssistant,
  billRecurringInvoices,
  builtInActions,
  contactTimeline,
  createDeal,
  createForm,
  createLandingPage,
  createQuote,
  createRecurringInvoice,
  createTemplate,
  createWorkflow,
  draftTicketReply,
  drain,
  findContactByEmail,
  getContact,
  getDeal,
  getQuote,
  landingPageStats,
  listEnrollments,
  listInvoices,
  listTasks,
  listTickets,
  nextBestActions,
  publishLandingPages,
  publishPortal,
  pullRelay,
  receivables,
  recipeToWorkflow,
  recordPayment,
  registerEmailActions,
  relayPublicBaseUrl,
  relaySetupRequest,
  replyToTicket,
  saveRelayConnection,
  saveSettings,
  sendPortalLink,
  sendQuote,
  setLandingPagePublished,
  setWorkflowStatus,
  ticketMessages,
  type ChatModel,
  type OutgoingEmail,
} from '@sam/core';
import { RelaySite, type Env } from '../src/worker.js';
import worker from '../src/worker.js';
import type { SqlLike, SqlValue } from '../src/store.js';
import { makeCtx } from '../../core/test/helpers.js';

/**
 * One whole day at a small florist, through every part of SAM at once: a campaign landing
 * page, a sign-up that starts an automation, a welcome email that gets opened, a quote the
 * customer accepts online, the invoice it turns into and its payment, a support request
 * from the customer portal answered with an AI draft, a subscription billing, and the
 * assistant. At the end, nothing is left broken, stuck or inconsistent.
 */
const ADMIN = 'admin-token-that-is-long-enough-1234567890';
const RELAY = 'https://relay.example';
const HOUR = 3_600_000;

function memorySql(): SqlLike {
  const db = new Database(':memory:');
  return {
    exec: (query: string, ...bindings: SqlValue[]) => {
      const st = db.prepare(query);
      if (st.reader) {
        const rows = st.all(...bindings) as Record<string, SqlValue>[];
        return { toArray: () => rows };
      }
      st.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

function fakeEnv(): Env {
  const sites = new Map<string, RelaySite>();
  return {
    ADMIN_TOKEN: ADMIN,
    SITES: {
      idFromName: (name: string) => name,
      get: (id: never) => {
        const name = id as string;
        let site = sites.get(name);
        if (site === undefined) {
          site = new RelaySite({ storage: { sql: memorySql() } });
          sites.set(name, site);
        }
        return { fetch: (r: Request) => site.fetch(r) };
      },
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('a whole business day', () => {
  it('runs from a campaign click to a paid invoice and an answered ticket, with nothing broken', async () => {
    // ---- Setting up (once) ----------------------------------------------------------------
    const ctx = makeCtx();
    const env = fakeEnv();
    // The relay reads the computer's clock: keep it at the florist's day, or links look expired.
    vi.useFakeTimers({ toFake: ['Date'] });
    const reach = (req: Request) => {
      vi.setSystemTime(ctx.now());
      return worker.fetch(req, env);
    };
    const visit = (path: string, init?: RequestInit) => reach(new Request(`${RELAY}${path}`, init));
    const relayFetch = ((input: string | URL | Request, init?: RequestInit) =>
      reach(new Request(input, init))) as typeof fetch;
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
      defaultCurrency: 'GBP',
      timezone: 'Europe/London',
    });
    const setup = await visit('/v1/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify(relaySetupRequest(ctx)),
    });
    const { siteId, pullKey } = (await setup.json()) as { siteId: string; pullKey: string };
    const conn = saveRelayConnection(ctx, { url: RELAY, siteId, pullKey });
    const base = relayPublicBaseUrl(conn);
    const site = base.slice(RELAY.length);
    saveSettings(ctx, { publicBaseUrl: base });

    const outbox: OutgoingEmail[] = [];
    const mail = {
      send: (e: OutgoingEmail) => {
        outbox.push(e);
        return Promise.resolve({ providerMessageId: `p${String(outbox.length)}` });
      },
    };
    const registry = registerEmailActions(builtInActions(), mail);

    createForm(ctx, {
      id: 'enquiry',
      name: 'Wedding enquiry',
      fields: [
        { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
        { key: 'name', label: 'First name', type: 'text', saveTo: 'firstName' },
        { key: 'date', label: 'Wedding date', type: 'date' },
      ],
      consentLabel: 'Send me ideas and offers',
    });
    const welcome = createTemplate(ctx, {
      name: 'Welcome',
      subject: 'Thanks {{firstName}}!',
      body: 'Hi {{firstName}}, we will call you soon. [See our work](https://bloom.example/gallery)',
    });
    const page = createLandingPage(ctx, {
      title: 'Wedding flowers',
      blocks: [
        { type: 'heading', text: 'Wedding flowers, done for you' },
        { type: 'form', formId: 'enquiry' },
      ],
    });
    setLandingPagePublished(ctx, page.id, true);
    expect(await publishLandingPages(ctx, relayFetch)).toEqual({ pages: 1 });

    // Automations, written the simple way the assistant writes them.
    const leads = createWorkflow(ctx, registry, {
      name: 'New wedding enquiries',
      definition: recipeToWorkflow(
        ctx,
        {
          name: 'New wedding enquiries',
          startWhen: 'form.submitted',
          steps: [
            { do: 'update_contact', with: { stage: 'lead' } },
            { do: 'create_task', with: { title: 'Call about the wedding', days: 1 } },
            { do: 'send_email', with: { templateId: welcome.id } },
          ],
        },
        registry,
      ),
    });
    const billing = createWorkflow(ctx, registry, {
      name: 'Invoice accepted quotes',
      definition: recipeToWorkflow(
        ctx,
        {
          name: 'Invoice accepted quotes',
          startWhen: 'quote.accepted',
          steps: [
            { do: 'update_contact', with: { lifecycleStage: 'customer' } },
            { do: 'invoice_accepted_quote', with: { dueDays: 7 } },
          ],
        },
        registry,
      ),
    });
    setWorkflowStatus(ctx, registry, leads.id, 'active');
    setWorkflowStatus(ctx, registry, billing.id, 'active');

    // ---- 9:00 A visitor comes from an Instagram ad and signs up --------------------------
    const landing = await visit(`${site}/p/wedding-flowers?utm_source=instagram&utm_campaign=june`);
    expect(landing.status).toBe(200);
    const signUp = await visit(`${site}/f/enquiry`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=tia%40mail.example&name=Tia&date=2027-06-12&_consent=yes&_page=wedding-flowers&_utm_source=instagram&_utm_campaign=june&_hp=',
    });
    expect(signUp.status).toBe(200);
    expect(await pullRelay(ctx, relayFetch)).toEqual({ saved: 2, rejected: [] });
    await drain(ctx, registry);

    const tia = findContactByEmail(ctx, 'tia@mail.example');
    if (tia === null) throw new Error('Tia was not saved');
    expect(tia).toMatchObject({ firstName: 'Tia', lifecycleStage: 'lead' });
    expect(listTasks(ctx, { contactId: tia.id, status: 'open' }).items.map((t) => t.title)).toEqual(
      ['Call about the wedding'],
    );
    expect(outbox.map((e) => e.subject)).toEqual(['Thanks Tia!']);
    expect(landingPageStats(ctx, page.id)).toMatchObject({ views: 1, signUps: 1, conversion: 1 });

    // ---- 9:30 She opens the welcome email ---------------------------------------------------
    const pixel = /https:\/\/relay\.example(\S+\/t\/o\/[A-Za-z0-9_.-]+)/.exec(
      outbox[0]?.html ?? '',
    )?.[1];
    expect(pixel).toBeDefined();
    ctx.advance(HOUR / 2);
    await visit(pixel ?? '');
    await pullRelay(ctx, relayFetch);

    // ---- 11:00 Sam calls her, opens a deal and sends a quote ------------------------------
    ctx.advance(HOUR + HOUR / 2);
    addNote(ctx, { body: 'Wants white peonies, 80 guests', contactId: tia.id });
    const deal = createDeal(ctx, { name: 'Tia wedding', contactId: tia.id });
    const quote = createQuote(ctx, {
      title: 'Wedding flowers',
      contactId: tia.id,
      dealId: deal.id,
      lines: [
        { name: 'Bridal bouquet', unitPrice: 180, quantity: 1 },
        { name: 'Table centrepieces', unitPrice: 45, quantity: 10, taxPercent: 20 },
      ],
    });
    await sendQuote(ctx, mail, quote.id);
    const quoteLink =
      /https:\/\/relay\.example(\S+\/q\/\S+)/.exec(outbox[1]?.text ?? '')?.[1] ?? '';

    // ---- 14:00 Tia accepts the quote online; the invoice goes out by itself ---------------
    ctx.advance(3 * HOUR);
    const accept = await visit(quoteLink, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=Tia+Ray&decision=accept',
    });
    expect(accept.status).toBe(200);
    await pullRelay(ctx, relayFetch);
    await drain(ctx, registry);
    expect(getQuote(ctx, quote.id).status).toBe('accepted');
    expect(getDeal(ctx, deal.id).amountCents).toBe(72_000);
    expect(getContact(ctx, tia.id).lifecycleStage).toBe('customer');
    const [invoice] = listInvoices(ctx, { contactId: tia.id });
    expect(invoice).toMatchObject({ status: 'open', totalCents: 72_000, quoteId: quote.id });
    expect(outbox.at(-1)?.subject).toBe('Invoice INV-1001 from Bloom');

    // ---- 15:00 She pays by bank transfer ----------------------------------------------------
    ctx.advance(HOUR);
    recordPayment(ctx, invoice?.id ?? '', {
      amount: 720,
      method: 'bank_transfer',
      reference: 'TIA-1',
    });
    expect(receivables(ctx)).toEqual([]);

    // ---- 16:00 She asks a question through her customer portal ------------------------------
    ctx.advance(HOUR);
    await sendPortalLink(ctx, mail, tia.id);
    const portal =
      /https:\/\/relay\.example(\S+\/portal\/[A-Za-z0-9_-]{43})/.exec(
        outbox.at(-1)?.text ?? '',
      )?.[1] ?? '';
    await publishPortal(ctx, relayFetch);
    const ask = await visit(`${portal}/new`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'subject=Can+we+add+a+flower+crown%3F&text=For+my+niece%2C+please.',
    });
    expect(ask.status).toBe(200);
    await pullRelay(ctx, relayFetch);
    const [ticket] = listTickets(ctx, { contactId: tia.id }).items;
    expect(ticket).toMatchObject({ subject: 'Can we add a flower crown?', status: 'new' });

    // The AI drafts an answer; Sam edits it and sends it.
    const ai: ChatModel = {
      name: 'fake',
      chat: () => Promise.resolve({ content: 'Of course! A crown is £35.', toolCalls: [] }),
    };
    const draft = await draftTicketReply(ctx, ai, ticket?.id ?? '');
    replyToTicket(ctx, ticket?.id ?? '', {
      body: `${draft.draft} We will add it to your order.`,
      author: 'Sam',
      status: 'solved',
    });
    await publishPortal(ctx, relayFetch);
    const portalPage = await (await visit(portal)).text();
    expect(portalPage).toContain('Of course! A crown is £35. We will add it to your order.');
    expect(portalPage).toContain('Solved');

    // ---- 17:00 Weekly flowers for the office start; the first invoice bills ----------------
    ctx.advance(HOUR);
    createRecurringInvoice(ctx, {
      contactId: tia.id,
      name: 'Office flowers',
      lines: [{ name: 'Weekly arrangement', unitPrice: 30, quantity: 1 }],
      unit: 'week',
    });
    const run = await billRecurringInvoices(ctx, mail);
    expect(run).toMatchObject({ problems: [] });
    expect(run.billed).toHaveLength(1);

    // ---- 18:00 Sam asks the assistant to plan tomorrow --------------------------------------
    ctx.advance(HOUR);
    let turn = 0;
    const assistant: ChatModel = {
      name: 'scripted',
      chat: () => {
        turn++;
        return Promise.resolve(
          turn === 1
            ? {
                content: '',
                toolCalls: [
                  {
                    id: 'call-1',
                    name: 'create_task',
                    arguments: {
                      title: 'Order peonies for Tia',
                      contact: 'tia@mail.example',
                      dueInDays: 1,
                    },
                  },
                ],
              }
            : { content: 'I have prepared a task to order peonies tomorrow.', toolCalls: [] },
        );
      },
    };
    const answer = await askAssistant(
      ctx,
      assistant,
      'Remind me to order peonies for Tia tomorrow',
    );
    expect(answer.changes.map((c) => c.summary)).toEqual([
      'Create task “Order peonies for Tia” for Tia (tia@mail.example), due in 1 day',
    ]);
    applyChanges(ctx, answer.changes);

    // ---- End of day: everything adds up -----------------------------------------------------
    const types = contactTimeline(ctx, tia.id, { limit: 100 })
      .items.map((e) => e.type)
      .reverse();
    for (const step of [
      'form.submitted',
      'email.sent',
      'email.opened',
      'quote.sent',
      'quote.accepted',
      'invoice.issued',
      'invoice.sent',
      'payment.received',
      'invoice.paid',
      'portal.request',
      'subscription.created',
      'subscription.billed',
    ]) {
      expect(types, step).toContain(step);
    }
    expect(types.indexOf('form.submitted')).toBeLessThan(types.indexOf('quote.accepted'));
    expect(types.indexOf('quote.accepted')).toBeLessThan(types.indexOf('invoice.paid'));
    // Every automation finished; no email failed; the to-do list is what Sam expects.
    expect(listEnrollments(ctx, { workflowId: leads.id }).map((e) => e.status)).toEqual([
      'completed',
    ]);
    expect(listEnrollments(ctx, { workflowId: billing.id }).map((e) => e.status)).toEqual([
      'completed',
    ]);
    expect(
      ctx.db.prepare("SELECT count(*) AS n FROM messages WHERE status = 'failed'").get(),
    ).toEqual({ n: 0 });
    expect(nextBestActions(ctx, tia.id)).toEqual([]);
    expect(listTasks(ctx, { contactId: tia.id, status: 'open' }).items.map((t) => t.title)).toEqual(
      ['Call about the wedding', 'Order peonies for Tia'],
    );
    expect(ticketMessages(ctx, ticket?.id ?? '').map((m) => m.kind)).toEqual(['customer', 'reply']);
    // The database is consistent.
    expect(ctx.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(ctx.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

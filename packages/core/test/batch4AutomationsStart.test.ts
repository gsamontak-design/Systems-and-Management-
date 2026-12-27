import { describe, expect, it } from 'vitest';
import { recipeToWorkflow } from '../src/ai/recipes.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { saveSettings } from '../src/settings/settings.js';
import { createContact } from '../src/crm/contacts.js';
import { recordEvent } from '../src/events/events.js';
import { listInvoices } from '../src/revenue/invoices.js';
import { createQuote, decideQuote, sendQuote } from '../src/revenue/quotes.js';
import { builtInActions } from '../src/workflows/actions.js';
import { registerAiActions } from '../src/workflows/aiSteps.js';
import { drain, enrollmentSteps, listEnrollments } from '../src/workflows/engine.js';
import { eventDetails } from '../src/workflows/eventRules.js';
import { createFieldJob, finishFieldJob } from '../src/service/fieldJobs.js';
import { setJobLines } from '../src/service/visitWork.js';
import { MORE_READY_MADE } from '../src/workflows/libraryMore.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

/** What happened, for the recipes that look at its details. */
const HAPPENED: Record<string, Record<string, unknown>> = {
  'price-page': { url: 'https://example.test/pricing' },
  'hot-lead': { from: 10, to: 75 },
  'happy-customers': { score: 10 },
  'complaint-emails': { text: 'This is a complaint, it broke' },
  'enquiry-details': { text: 'We want 4 June, budget 900' },
};
/** What each recipe leaves behind, beyond the tasks and notes most of them make. */
const count = (ctx: ReturnType<typeof makeCtx>, table: string): number =>
  ctx.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;

describe('more ready-made automations', () => {
  it.each(MORE_READY_MADE.map((r) => [r.id, r] as const))(
    '%s runs once, end to end',
    async (id, r) => {
      const ctx = makeCtx();
      const transport = { send: () => Promise.resolve({ providerMessageId: ctx.newId() }) };
      const registry = registerAiActions(registerEmailActions(builtInActions(), transport), () => ({
        name: 'fake',
        chat: () =>
          Promise.resolve({
            content: JSON.stringify({ category: 'Complaint', date: '4 June', budget: '900' }),
            toolCalls: [],
          }),
      }));
      saveSettings(ctx, {
        fromName: 'Oak',
        fromEmail: 'hello@oak.test',
        businessName: 'Oak Ltd',
        postalAddress: '1 Oak Road, London',
        publicBaseUrl: 'https://links.oak.test',
      });
      const contact = createContact(ctx, { firstName: 'Ann', email: 'ann@example.test' });
      if (id === 'accepted-quote') {
        const q = createQuote(ctx, {
          title: 'Garden',
          contactId: contact.id,
          lines: [{ name: 'Work', quantity: 1, unitPrice: 1200 }],
        });
        await sendQuote(ctx, transport, q.id);
        decideQuote(ctx, q.id, { decision: 'accepted', by: 'Ann' });
      }
      if (id === 'visit-invoice') {
        const visit = createFieldJob(ctx, {
          title: 'Fix',
          day: '2026-12-03',
          contactId: contact.id,
        });
        setJobLines(ctx, visit.id, [{ name: 'Time', quantity: 1, unitPrice: 40 }]);
        finishFieldJob(ctx, visit.id, { workDone: 'Fixed' });
      }
      const wf = createWorkflow(ctx, registry, {
        name: r.recipe.name,
        definition: recipeToWorkflow(ctx, r.recipe, registry),
      });
      // Nothing happens until a person switches it on.
      expect(wf.status).toBe('draft');
      ctx.advance(1000);
      setWorkflowStatus(ctx, registry, wf.id, 'active');
      recordEvent(ctx, {
        type: r.recipe.startWhen,
        contactId: contact.id,
        source: 'system',
        properties: HAPPENED[id] ?? { name: 'Service plan', subject: 'Hello' },
      });
      for (let i = 0; i < 5; i++) {
        await drain(ctx, registry);
        ctx.advance(91 * DAY);
      }
      const runs = listEnrollments(ctx, { workflowId: wf.id });
      expect(runs).toHaveLength(1);
      const steps = enrollmentSteps(ctx, runs[0]?.id ?? '');
      expect(steps.filter((s) => s.outcome === 'failed')).toEqual([]);
      expect(runs[0]?.status).toBe('completed');
      // Something came of it: a task, a note, a ticket, a message or an invoice.
      const made = ['tasks', 'notes', 'tickets', 'messages'].map((t) => count(ctx, t));
      expect(made.reduce((a, b) => a + b, 0) + listInvoices(ctx).length).toBeGreaterThan(0);
      if (id === 'accepted-quote') expect(listInvoices(ctx)[0]?.status).toBe('open');
    },
  );
});

describe('starting from what people do', () => {
  const setup = (trigger: Record<string, unknown>) => {
    const ctx = makeCtx();
    const registry = builtInActions();
    const contact = createContact(ctx, { firstName: 'Ann' });
    const wf = createWorkflow(ctx, registry, {
      name: 'Watch',
      definition: {
        trigger: { type: 'event', eventType: 'page.viewed', ...trigger },
        entry: 's1',
        nodes: [
          { id: 's1', type: 'action', action: 'add_note', params: { text: 'Seen' }, next: null },
        ],
        reenroll: { after: { minutes: 1 } },
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const look = async (url: string) => {
      ctx.advance(DAY);
      recordEvent(ctx, {
        type: 'page.viewed',
        contactId: contact.id,
        source: 'tracking',
        properties: { url, visit: { source: 'Google' }, contactId: 'x' },
      });
      await drain(ctx, registry);
      return listEnrollments(ctx, { workflowId: wf.id }).length;
    };
    return { ctx, look };
  };

  it('only when a detail of it fits', async () => {
    const { ctx, look } = setup({
      rules: [
        { field: 'url', op: 'contains', compare: '/PRICES' },
        { field: 'visit.source', op: 'equals', compare: 'google' },
        { field: 'nothing', op: 'is_empty' },
      ],
    });
    expect(await look('https://oak.test/about')).toBe(0);
    expect(await look('https://oak.test/prices')).toBe(1);
    expect(eventDetails(ctx, 'page.viewed')).toEqual(['url', 'title', 'visit.source']);
  });

  it('only once it has happened often enough, counting just what fits', async () => {
    const { look } = setup({
      rules: [{ field: 'url', op: 'contains', compare: 'prices' }],
      atLeast: { times: 3, withinDays: 4 },
    });
    expect(await look('https://oak.test/prices')).toBe(0);
    expect(await look('https://oak.test/prices')).toBe(0);
    expect(await look('https://oak.test/about')).toBe(0);
    expect(await look('https://oak.test/prices')).toBe(1);
    // The first two are now more than four days back.
    expect(await look('https://oak.test/about')).toBe(1);
    expect(await look('https://oak.test/prices')).toBe(1);
  });

  it('refuses rules it cannot use', () => {
    expect(() => setup({ rules: [{ field: '__proto__ x', op: 'equals' }] })).toThrow();
    expect(() => setup({ atLeast: { times: 1, withinDays: 7 } })).toThrow();
  });
});

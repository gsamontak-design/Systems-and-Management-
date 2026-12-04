import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import { subscribe } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { recordEvent } from '../src/events/events.js';
import { bestSubject, emailResults, subjectResults } from '../src/insights/emailResults.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

describe('A/B tests of subject lines', () => {
  it('tries two subject lines, then sends the one opened most to everyone else', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
    });
    const sent: OutgoingEmail[] = [];
    const transport: EmailTransport = {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: e.messageId });
      },
    };
    const registry = registerEmailActions(builtInActions(), transport);
    const tpl = createTemplate(ctx, {
      name: 'Spring',
      subject: 'Spring is here',
      body: 'Hi {{firstName}}',
      kind: 'marketing',
    });
    expect(subjectResults(ctx, tpl.id)).toEqual([]);
    const B = '{{firstName}}, fresh tulips';
    const wf = createWorkflow(ctx, registry, {
      name: 'Test',
      definition: {
        trigger: { type: 'manual' },
        entry: 'split',
        nodes: [
          {
            id: 'split',
            type: 'split',
            branches: [
              { weight: 30, next: 'a' },
              { weight: 30, next: 'b' },
              { weight: 40, next: 'wait' },
            ],
          },
          {
            id: 'a',
            type: 'action',
            action: 'send_email',
            params: { templateId: tpl.id, subject: 'Spring is here' },
            next: null,
          },
          {
            id: 'b',
            type: 'action',
            action: 'send_email',
            params: { templateId: tpl.id, subject: B },
            next: null,
          },
          { id: 'wait', type: 'wait', duration: { hours: 4 }, next: 'winner' },
          {
            id: 'winner',
            type: 'action',
            action: 'send_email',
            params: { templateId: tpl.id, bestOf: ['Spring is here', B] },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    for (let i = 0; i < 40; i += 1) {
      const c = createContact(ctx, {
        email: `p${String(i)}@mail.example`,
        firstName: `P${String(i)}`,
      });
      subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
      enrollContact(ctx, wf.id, c.id);
    }
    await drain(ctx, registry);
    const first = sent.length;
    expect(first).toBeGreaterThan(10);
    expect(sent.some((e) => e.subject.endsWith(', fresh tulips'))).toBe(true);
    expect(sent.some((e) => e.subject === 'Spring is here')).toBe(true);
    // Before anyone opens, the first subject wins a tie.
    expect(bestSubject(ctx, tpl.id, wf.id, ['Spring is here', B])).toBe('Spring is here');
    // People open the B emails.
    for (const e of sent.filter((x) => x.subject.endsWith('tulips'))) {
      recordEvent(ctx, {
        type: 'email.opened',
        anonymousId: 'x',
        source: 'tracking',
        properties: { messageId: e.messageId },
      });
    }
    ctx.advance(4 * 3_600_000 + 60_000);
    await drain(ctx, registry);
    const winners = sent.slice(first);
    expect(winners.length).toBeGreaterThan(5);
    expect(winners.every((e) => e.subject.endsWith(', fresh tulips'))).toBe(true);
    const results = emailResults(ctx, tpl.id).subjects;
    expect(results.map((r) => r.subject)).toEqual(['Spring is here', B]);
    expect(results[1]?.openRate).toBeGreaterThan(0);
    expect(results[0]?.opened).toBe(0);
    // Only this automation's sends count, without the winner step's own.
    const tested = subjectResults(ctx, tpl.id, wf.id, 'winner');
    expect(tested.reduce((n, r) => n + r.sent, 0)).toBe(first);
    expect(bestSubject(ctx, tpl.id, 'other', [])).toBe('');
  });
});

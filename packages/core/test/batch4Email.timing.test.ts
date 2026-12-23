import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import {
  bestHour,
  bestTimeSummary,
  busiestHour,
  nextInHour,
  usualHour,
} from '../src/channels/bestTime.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { recordEvent } from '../src/events/events.js';
import { subjectVerdict } from '../src/insights/subjectTest.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const setup = () => {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'America/New_York',
  });
  const read = (contactId: string, messageId: string, at: string, type = 'email.opened') =>
    recordEvent(ctx, {
      type,
      contactId,
      source: 'tracking',
      occurredAt: at,
      properties: { messageId },
    });
  return { ctx, read };
};

describe('best time to send', () => {
  it('finds the hour most reading happens around', () => {
    expect(busiestHour([7, 8, 8, 20])).toBe(8);
    expect(busiestHour([23, 0, 0, 1])).toBe(0);
    expect(busiestHour([])).toBe(0);
  });

  it('uses the person’s own hour after three emails read, in the business’s time zone', () => {
    const { ctx, read } = setup();
    const c = createContact(ctx, { email: 'ann@x.example' });
    read(c.id, 'm1', '2026-11-20T23:10:00Z'); // 18:10 in New York
    read(c.id, 'm1', '2026-11-21T08:00:00Z'); // the same email again: only the first counts
    read(c.id, 'm2', '2026-11-22T23:40:00Z', 'email.clicked');
    expect(bestHour(ctx, c.id)).toEqual({ hour: 10, from: 'usual' });
    // A program's opens never count, and nor does anything older than a year.
    for (const m of ['r1', 'r2', 'r3']) read(c.id, m, '2026-11-22T03:00:00Z', 'robot.email_opened');
    read(c.id, 'old', '2025-06-01T12:00:00Z');
    expect(bestHour(ctx, c.id).from).toBe('usual');
    read(c.id, 'm3', '2026-11-24T23:05:00Z');
    expect(bestHour(ctx, c.id)).toEqual({ hour: 18, from: 'person' });
    const other = createContact(ctx, { email: 'bo@x.example' });
    expect(bestTimeSummary(ctx, [c.id, other.id])).toEqual({
      own: 1,
      others: 1,
      usual: { hour: 10, from: 'usual' },
    });
  });

  it('falls back to when everyone else reads, once enough emails were read', () => {
    const { ctx, read } = setup();
    const c = createContact(ctx, { email: 'ann@x.example' });
    for (let i = 0; i < 30; i += 1) read(c.id, `m${String(i)}`, '2026-11-20T12:10:00Z');
    expect(usualHour(ctx)).toEqual({ hour: 7, from: 'everyone' });
  });

  it('picks the next such hour, today or tomorrow, across a month end', () => {
    const { ctx } = setup();
    const at = new Date('2026-11-30T15:30:00Z'); // 10:30 in New York
    expect(nextInHour(ctx, 10, at)).toBe(at);
    expect(nextInHour(ctx, 18, at).toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(nextInHour(ctx, 7, at).toISOString()).toBe('2026-12-01T12:00:00.000Z');
  });

  it('holds each email until that hour, then sends it once', async () => {
    const { ctx, read } = setup();
    const sent: string[] = [];
    const registry = registerEmailActions(builtInActions(), {
      send: (e) => {
        sent.push(e.to);
        return Promise.resolve({ providerMessageId: e.messageId });
      },
    });
    const t = createTemplate(ctx, { name: 'N', subject: 'S', body: 'Hi', kind: 'transactional' });
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const bo = createContact(ctx, { email: 'bo@x.example' });
    const from = ctx.now();
    const inTwo = new Date(from.getTime() + 2 * 3_600_000);
    for (const [i, days] of [5, 6, 7].entries())
      read(ann.id, `m${String(i)}`, new Date(inTwo.getTime() - days * 86_400_000).toISOString());
    const usual = nextInHour(ctx, 10, from);
    const wf = createWorkflow(ctx, registry, {
      name: 'W',
      definition: {
        trigger: { type: 'manual' },
        entry: 's',
        nodes: [
          {
            id: 's',
            type: 'action',
            action: 'send_email',
            params: { templateId: t.id, bestTimeAfter: from.toISOString(), usualHour: 10 },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    enrollContact(ctx, wf.id, bo.id);
    await drain(ctx, registry);
    const early = usual > from ? [] : ['bo@x.example'];
    expect(sent).toEqual(early);
    ctx.advance(2 * 3_600_000 + 60_000);
    await drain(ctx, registry);
    expect(sent).toContain('ann@x.example');
    ctx.advance(24 * 3_600_000);
    await drain(ctx, registry);
    expect([...sent].sort()).toEqual(['ann@x.example', 'bo@x.example']);
  });
});

describe('testing several subject lines', () => {
  const r = (subject: string, sent: number, opened: number) => ({ subject, sent, opened });
  it('says when a result is clear, not clear, or too small to tell', () => {
    expect(subjectVerdict([r('A', 500, 100)])).toBeNull();
    expect(subjectVerdict([r('A', 20, 2), r('B', 20, 9)])).toEqual({
      verdict: 'too_little',
      best: 'B',
    });
    expect(subjectVerdict([r('A', 500, 100), r('B', 500, 110), r('C', 500, 105)])).toEqual({
      verdict: 'unclear',
      best: 'B',
    });
    expect(subjectVerdict([r('A', 500, 100), r('B', 500, 200), r('C', 500, 105)])).toEqual({
      verdict: 'clear',
      best: 'B',
    });
    expect(subjectVerdict([r('A', 0, 0), r('B', 0, 0)])?.verdict).toBe('too_little');
  });

  it('asks for a bigger difference the more lines are compared', () => {
    const two = [r('A', 1000, 200), r('B', 1000, 240)];
    expect(subjectVerdict(two)?.verdict).toBe('clear');
    expect(
      subjectVerdict([...two, r('C', 1000, 200), r('D', 1000, 200), r('E', 1000, 200)])?.verdict,
    ).toBe('unclear');
    const six = ['A', 'B', 'C', 'D', 'E', 'F'].map((s) => r(s, 1000, s === 'F' ? 400 : 200));
    expect(subjectVerdict(six)?.verdict).toBe('clear');
  });
});

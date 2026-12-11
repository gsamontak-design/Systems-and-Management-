import { describe, expect, it } from 'vitest';
import type { ChatModel } from '../src/ai/model.js';
import { draftSocialPost } from '../src/ai/helpers.js';
import {
  createSocialPost,
  deleteSocialPost,
  getSocialPost,
  marketingCalendar,
  markPosted,
  updateSocialPost,
} from '../src/marketing/calendar.js';
import { createContact } from '../src/crm/contacts.js';
import { createSegment } from '../src/crm/segments.js';
import { subscribe } from '../src/channels/consent.js';
import { registerEmailActions } from '../src/channels/actions.js';
import { createTemplate } from '../src/channels/templates.js';
import { sendEmail } from '../src/channels/email.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

describe('the marketing calendar and social planner', () => {
  it('plans posts and shows them with planned and sent emails and scheduled runs', async () => {
    const ctx = makeCtx();
    ctx.advance(new Date('2026-12-04T10:00:00Z').getTime() - ctx.now().getTime());
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
    });
    const post = createSocialPost(ctx, {
      channel: 'instagram',
      text: 'Tulips are in!\nCome and see',
      plannedFor: '2026-12-10T09:00:00Z',
    });
    expect(post.status).toBe('planned');
    expect(() =>
      createSocialPost(ctx, {
        channel: 'myspace' as never,
        text: 'x',
        plannedFor: '2026-12-10T09:00:00Z',
      }),
    ).toThrow();
    const moved = updateSocialPost(ctx, post.id, {
      plannedFor: '2026-12-11T09:00:00+01:00',
      link: 'https://bloom.example/tulips',
    });
    expect(moved.plannedFor).toBe('2026-12-11T08:00:00.000Z');
    expect(updateSocialPost(ctx, post.id, { text: 'Tulips are in!' }).link).toBe(
      'https://bloom.example/tulips',
    );
    const other = createSocialPost(ctx, {
      channel: 'x',
      text: 'Old post',
      plannedFor: '2027-03-01T09:00:00Z',
    });

    // A campaign planned for later, an email already sent and a scheduled automation.
    const transport = { send: () => Promise.resolve({ providerMessageId: 'p' }) };
    const registry = registerEmailActions(builtInActions(), transport);
    const tpl = createTemplate(ctx, { name: 'Spring', subject: 'Spring', body: 'x' });
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'form' });
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: tpl.id });
    const later = createWorkflow(ctx, registry, {
      name: 'Email "Spring" to All (2026-12-12 10:00)',
      definition: {
        trigger: { type: 'manual' },
        entry: 'later',
        nodes: [
          { id: 'later', type: 'wait', duration: { days: 8 }, next: 'send' },
          {
            id: 'send',
            type: 'action',
            action: 'send_email',
            params: { templateId: tpl.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, later.id, 'active');
    enrollContact(ctx, later.id, ann.id);
    await drain(ctx, registry);
    const list = createSegment(ctx, {
      name: 'All',
      filter: { field: 'email', op: 'contains', value: '@' },
    });
    const weekly = createWorkflow(ctx, registry, {
      name: 'Weekly tip',
      definition: {
        trigger: { type: 'schedule', every: 'week', weekday: 1, segmentId: list.id },
        entry: 'a',
        nodes: [
          { id: 'a', type: 'action', action: 'create_task', params: { title: 'x' }, next: null },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, weekly.id, 'active');
    createWorkflow(ctx, registry, {
      name: 'Off schedule',
      definition: {
        trigger: { type: 'schedule', every: 'day', segmentId: list.id },
        entry: 'a',
        nodes: [
          { id: 'a', type: 'action', action: 'create_task', params: { title: 'x' }, next: null },
        ],
      },
    });

    const items = marketingCalendar(ctx, '2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z');
    expect(items.map((i) => [i.at.slice(0, 10), i.kind, i.title, i.done])).toEqual([
      ['2026-12-04', 'email', 'Sent “Spring” to 1 person', true],
      ['2026-12-07', 'automation', 'Weekly tip', false],
      ['2026-12-11', 'post', 'instagram: Tulips are in!', false],
      ['2026-12-12', 'email', 'Email "Spring" to All (1 person)', false],
    ]);
    markPosted(ctx, post.id);
    expect(() => markPosted(ctx, post.id)).toThrow('already posted');
    expect(getSocialPost(ctx, post.id).postedAt).not.toBeNull();
    expect(marketingCalendar(ctx, '2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z')[0]?.done).toBe(
      true,
    );
    expect(marketingCalendar(ctx, '2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z')).toEqual([]);
    deleteSocialPost(ctx, other.id);
    expect(() => getSocialPost(ctx, other.id)).toThrow();
    for (const [a, b] of [
      ['nope', '2026-12-01T00:00:00Z'],
      ['2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z'],
      ['2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z'],
    ] as const) {
      expect(() => marketingCalendar(ctx, a, b)).toThrow();
    }
  });

  it('drafts a post with the local AI, kept within the channel limit', async () => {
    const ctx = makeCtx();
    const model = (reply: string): ChatModel => ({
      name: 'fake',
      chat: () => Promise.resolve({ content: reply, toolCalls: [] }),
    });
    expect(
      await draftSocialPost(ctx, model('"Fresh tulips! #flowers"'), {
        about: 'tulips',
        channel: 'facebook',
      }),
    ).toEqual({
      text: 'Fresh tulips! #flowers',
      warnings: [],
    });
    expect(
      (await draftSocialPost(ctx, model('x'.repeat(400)), { about: 'tulips', channel: 'x' })).text,
    ).toHaveLength(270);
    await expect(draftSocialPost(ctx, model('x'), { about: ' ', channel: 'x' })).rejects.toThrow(
      'Say what the post is about',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { activityCounts, logActivity } from '../src/crm/logging.js';
import { makeCtx } from './helpers.js';

describe('logging calls and meetings', () => {
  it('puts calls and meetings on the timeline and counts them per person', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@mail.example' });
    const asKim = { ...ctx, actor: { kind: 'user' as const, id: 'u1', name: 'Kim' } };
    const call = logActivity(asKim, {
      contactId: ann.id,
      kind: 'call',
      outcome: 'connected',
      notes: 'Wants peonies',
      minutes: 12,
    });
    expect(call).toMatchObject({
      type: 'call.logged',
      contactId: ann.id,
      properties: { outcome: 'connected', notes: 'Wants peonies', minutes: 12, by: 'Kim' },
    });
    logActivity(asKim, { contactId: ann.id, kind: 'call', outcome: 'no answer', notes: '' });
    const earlier = new Date(ctx.now().getTime() - 3_600_000).toISOString();
    expect(
      logActivity(ctx, { contactId: ann.id, kind: 'meeting', outcome: 'completed', at: earlier })
        .occurredAt,
    ).toBe(earlier);
    expect(() =>
      logActivity(ctx, { contactId: ann.id, kind: 'meeting', outcome: 'connected' }),
    ).toThrow('a meeting outcome is one of: completed');
    expect(() =>
      logActivity(ctx, {
        contactId: ann.id,
        kind: 'call',
        outcome: 'busy',
        at: new Date(ctx.now().getTime() + 86_400_000).toISOString(),
      }),
    ).toThrow('after it happens');
    expect(() => logActivity(ctx, { contactId: 'nope', kind: 'call', outcome: 'busy' })).toThrow(
      'not found',
    );
    expect(activityCounts(ctx, 7)).toEqual([
      { by: 'Kim', calls: 2, connected: 1, meetings: 0 },
      { by: 'Someone', calls: 0, connected: 0, meetings: 1 },
    ]);
    expect(activityCounts(ctx, 0)).toHaveLength(2);
  });
});

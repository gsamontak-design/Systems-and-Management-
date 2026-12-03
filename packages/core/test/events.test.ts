import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact, setContactArchived, updateContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, moveDeal } from '../src/crm/deals.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import {
  companyTimeline,
  contactTimeline,
  dealTimeline,
  eventsAfter,
  getEvent,
  identify,
  recordEvent,
} from '../src/events/events.js';
import { makeCtx, type TestCtx } from './helpers.js';

const types = (page: { items: { type: string }[] }) => page.items.map((e) => e.type);

function contact(ctx: TestCtx, email = 'jane@acme.io') {
  return createContact(ctx, { email, firstName: 'Jane' });
}

describe('recordEvent', () => {
  it('records an event with defaults and reads it back', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    const e = recordEvent(ctx, {
      type: 'email.opened',
      contactId: c.id,
      properties: { messageId: 'm1' },
    });
    expect(e).toMatchObject({
      type: 'email.opened',
      contactId: c.id,
      anonymousId: null,
      source: 'api',
      occurredAt: '2026-12-03T00:00:00.000Z',
      recordedAt: '2026-12-03T00:00:00.000Z',
      properties: { messageId: 'm1' },
    });
    expect(getEvent(ctx, e.id)).toEqual(e);
    expect(() => getEvent(ctx, 'missing')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('accepts a past occurredAt with a timezone offset and normalizes it to UTC', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    const e = recordEvent(ctx, {
      type: 'page.viewed',
      contactId: c.id,
      occurredAt: '2026-12-02T23:00:00+01:00',
    });
    expect(e.occurredAt).toBe('2026-12-02T22:00:00.000Z');
  });

  it('returns the original event for a repeated idempotency key', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    const a = recordEvent(ctx, { type: 'webhook.received', contactId: c.id, idempotencyKey: 'k1' });
    ctx.advance(1000);
    const b = recordEvent(ctx, { type: 'webhook.received', contactId: c.id, idempotencyKey: 'k1' });
    expect(b).toEqual(a);
    expect(types(contactTimeline(ctx, c.id, { types: ['webhook.*'] }))).toEqual([
      'webhook.received',
    ]);
  });

  it.each([
    ['a bad type', { type: 'Email Opened', anonymousId: 'v' }],
    ['a type with no dot', { type: 'opened', anonymousId: 'v' }],
    ['no subject', { type: 'email.opened' }],
    ['an unknown source', { type: 'email.opened', anonymousId: 'v', source: 'hacker' }],
    ['a bad date', { type: 'email.opened', anonymousId: 'v', occurredAt: 'yesterday' }],
    [
      'a future date',
      { type: 'email.opened', anonymousId: 'v', occurredAt: '2026-12-03T00:10:00Z' },
    ],
    [
      'huge properties',
      { type: 'email.opened', anonymousId: 'v', properties: { x: 'y'.repeat(40_000) } },
    ],
    [
      'deep properties',
      {
        type: 'email.opened',
        anonymousId: 'v',
        properties: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
      },
    ],
    ['extra keys', { type: 'email.opened', anonymousId: 'v', sql: 'x' }],
  ])('rejects %s', (_label, input) => {
    const ctx = makeCtx();
    expect(() => recordEvent(ctx, input as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  it('allows a little clock drift into the future', () => {
    const ctx = makeCtx();
    expect(
      recordEvent(ctx, {
        type: 'page.viewed',
        anonymousId: 'v',
        occurredAt: '2026-12-03T00:04:00Z',
      }).occurredAt,
    ).toBe('2026-12-03T00:04:00.000Z');
  });

  it('rejects unknown contacts, companies and deals', () => {
    const ctx = makeCtx();
    for (const key of ['contactId', 'companyId', 'dealId']) {
      expect(() => recordEvent(ctx, { type: 'x.y', [key]: 'missing' })).toThrow(
        expect.objectContaining({ code: 'NOT_FOUND' }),
      );
    }
  });

  it('cannot be edited once written', () => {
    const ctx = makeCtx();
    const e = recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v' });
    for (const sql of [
      "UPDATE events SET type = 'x.y' WHERE id = ?",
      'UPDATE events SET properties = \'{"a":1}\' WHERE id = ?',
      "UPDATE events SET occurred_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
    ]) {
      expect(() => ctx.db.prepare(sql).run(e.id)).toThrow(/append-only/);
    }
  });
});

describe('CRM changes on the timeline', () => {
  it('records contact creation, field changes, lifecycle changes and archiving', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'score', label: 'Score', type: 'number' });
    const c = contact(ctx);
    ctx.advance(1000);
    updateContact(ctx, c.id, { lastName: 'Doe', lifecycleStage: 'lead', custom: { score: 5 } });
    ctx.advance(1000);
    updateContact(ctx, c.id, { lastName: 'Doe' });
    updateContact(ctx, c.id, { custom: { score: null } });
    ctx.advance(1000);
    setContactArchived(ctx, c.id, true);
    setContactArchived(ctx, c.id, true);
    ctx.advance(1000);
    setContactArchived(ctx, c.id, false);
    const t = contactTimeline(ctx, c.id);
    expect(types(t)).toEqual([
      'contact.restored',
      'contact.archived',
      'contact.updated',
      'contact.lifecycle_changed',
      'contact.updated',
      'contact.created',
    ]);
    expect(t.items[4]?.properties).toEqual({
      changes: {
        lastName: { from: null, to: 'Doe' },
        lifecycleStage: { from: 'subscriber', to: 'lead' },
        'custom.score': { from: null, to: 5 },
      },
    });
    expect(t.items[3]?.properties).toEqual({ from: 'subscriber', to: 'lead' });
    expect(t.items[2]?.properties).toEqual({ changes: { 'custom.score': { from: 5, to: null } } });
  });

  it('records deals on the contact, company and deal timelines, with won and lost', () => {
    const ctx = makeCtx();
    const sales = ensureDefaultPipeline(ctx);
    const won = sales.stages.find((s) => s.outcome === 'won')?.id ?? '';
    const lost = sales.stages.find((s) => s.outcome === 'lost')?.id ?? '';
    const company = createCompany(ctx, { name: 'Acme', domain: 'acme.io' });
    const c = contact(ctx);
    const d = createDeal(ctx, { name: 'Big', amount: 100, contactId: c.id, companyId: company.id });
    ctx.advance(1000);
    moveDeal(ctx, d.id, won);
    ctx.advance(1000);
    moveDeal(ctx, d.id, lost);
    expect(types(dealTimeline(ctx, d.id))).toEqual([
      'deal.lost',
      'deal.stage_changed',
      'deal.won',
      'deal.stage_changed',
      'deal.created',
    ]);
    expect(dealTimeline(ctx, d.id).items[2]?.properties).toEqual({
      amountCents: 10000,
      currency: 'USD',
    });
    expect(types(contactTimeline(ctx, c.id, { types: ['deal.won', 'deal.lost'] }))).toEqual([
      'deal.lost',
      'deal.won',
    ]);
    expect(types(companyTimeline(ctx, company.id))).toContain('company.created');
    expect(types(companyTimeline(ctx, company.id))).toContain('contact.created');
    const solo = createDeal(ctx, { name: 'Solo' });
    expect(types(dealTimeline(ctx, solo.id))).toEqual(['deal.created']);
  });

  it('keeps every event when contacts are merged', () => {
    const ctx = makeCtx();
    const a = contact(ctx, 'a@x.io');
    const b = contact(ctx, 'b@x.io');
    recordEvent(ctx, { type: 'email.opened', contactId: b.id });
    identify(ctx, 'visitor-b', b.id);
    mergeContacts(ctx, a.id, b.id);
    const t = types(contactTimeline(ctx, a.id));
    expect(t[0]).toBe('contact.merged');
    expect(t.filter((x) => x === 'contact.created')).toHaveLength(2);
    expect(t).toContain('email.opened');
    expect(recordEvent(ctx, { type: 'page.viewed', anonymousId: 'visitor-b' }).contactId).toBe(
      a.id,
    );
  });

  it('cleans up events when records are deleted', () => {
    const ctx = makeCtx();
    const company = createCompany(ctx, { name: 'Acme' });
    const c = contact(ctx);
    const deal = createDeal(ctx, { name: 'D', companyId: company.id });
    ctx.db.prepare('DELETE FROM deals WHERE id = ?').run(deal.id);
    expect(types(companyTimeline(ctx, company.id))).toContain('deal.created');
    ctx.db.prepare('DELETE FROM companies WHERE id = ?').run(company.id);
    const lone = createDeal(ctx, { name: 'Lone' });
    ctx.db.prepare('DELETE FROM deals WHERE id = ?').run(lone.id);
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(c.id);
    expect(eventsAfter(ctx, null)).toEqual([]);
  });
});

describe('identify', () => {
  it('moves an anonymous visitor history onto the contact and links future events', () => {
    const ctx = makeCtx();
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v1', properties: { url: '/pricing' } });
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v1', properties: { url: '/signup' } });
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v2' });
    const c = contact(ctx);
    expect(identify(ctx, 'v1', c.id)).toBe(2);
    expect(identify(ctx, 'v1', c.id)).toBe(0);
    expect(recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v1' }).contactId).toBe(c.id);
    expect(types(contactTimeline(ctx, c.id, { types: ['page.*'] }))).toHaveLength(3);
  });

  it('refuses to link one visitor to two contacts', () => {
    const ctx = makeCtx();
    const a = contact(ctx, 'a@x.io');
    const b = contact(ctx, 'b@x.io');
    identify(ctx, 'v', a.id);
    expect(() => identify(ctx, 'v', b.id)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => identify(ctx, ' ', a.id)).toThrow(expect.objectContaining({ code: 'VALIDATION' }));
    expect(() => identify(ctx, 'w', 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});

describe('timelines', () => {
  it('orders by when things happened and pages with a cursor', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    ctx.advance(60_000);
    for (const minute of [5, 1, 3, 3]) {
      recordEvent(ctx, {
        type: 'page.viewed',
        contactId: c.id,
        occurredAt: `2026-12-02T00:0${minute}:00Z`,
        properties: { minute },
      });
    }
    const p1 = contactTimeline(ctx, c.id, { limit: 2, types: ['page.viewed'] });
    expect(p1.items.map((e) => e.properties.minute)).toEqual([5, 3]);
    const p2 = contactTimeline(ctx, c.id, {
      limit: 2,
      types: ['page.viewed'],
      before: p1.nextCursor ?? '',
    });
    expect(p2.items.map((e) => e.properties.minute)).toEqual([3, 1]);
    expect(p2.nextCursor).toBeNull();
    expect(types(contactTimeline(ctx, c.id))[0]).toBe('contact.created');
  });

  it('rejects bad options and unknown subjects', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    expect(() => contactTimeline(ctx, c.id, { before: 'nope' })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => contactTimeline(ctx, c.id, { types: ["x' OR 1=1"] })).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
    expect(() => contactTimeline(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => companyTimeline(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
    expect(() => dealTimeline(ctx, 'missing')).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });

  it('streams every event in recorded order for workflow triggers', () => {
    const ctx = makeCtx();
    contact(ctx, 'a@x.io');
    contact(ctx, 'b@x.io');
    recordEvent(ctx, { type: 'page.viewed', anonymousId: 'v' });
    const all = eventsAfter(ctx, null);
    expect(all.map((e) => e.type)).toEqual(['contact.created', 'contact.created', 'page.viewed']);
    expect(eventsAfter(ctx, all[0]?.id ?? '', 1).map((e) => e.id)).toEqual([all[1]?.id]);
    expect(eventsAfter(ctx, all[2]?.id ?? '')).toEqual([]);
  });

  it('loads a 5,000-event timeline page quickly', () => {
    const ctx = makeCtx();
    const c = contact(ctx);
    ctx.db.transaction(() => {
      for (let i = 0; i < 5000; i++)
        recordEvent(ctx, { type: 'page.viewed', contactId: c.id, properties: { i } });
    })();
    const start = performance.now();
    expect(contactTimeline(ctx, c.id, { limit: 50 }).items).toHaveLength(50);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

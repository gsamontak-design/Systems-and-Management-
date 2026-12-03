import { describe, expect, it } from 'vitest';
import { applyCustomValues, defineCustomField, listCustomFields } from '../src/crm/customFields.js';
import { makeCtx } from './helpers.js';

describe('custom fields', () => {
  it('defines and lists fields per object type', () => {
    const ctx = makeCtx();
    const f = defineCustomField(ctx, {
      objectType: 'contact',
      key: 'plan',
      label: 'Plan',
      type: 'select',
      options: ['free', 'pro'],
    });
    defineCustomField(ctx, { objectType: 'company', key: 'seats', label: 'Seats', type: 'number' });
    expect(f).toMatchObject({
      key: 'plan',
      type: 'select',
      options: ['free', 'pro'],
      required: false,
    });
    expect(listCustomFields(ctx, 'contact').map((d) => d.key)).toEqual(['plan']);
    expect(listCustomFields(ctx, 'company').map((d) => d.key)).toEqual(['seats']);
    expect(listCustomFields(ctx, 'deal')).toEqual([]);
  });

  it('rejects duplicate keys with CONFLICT', () => {
    const ctx = makeCtx();
    defineCustomField(ctx, { objectType: 'contact', key: 'x', label: 'X', type: 'text' });
    expect(() =>
      defineCustomField(ctx, { objectType: 'contact', key: 'x', label: 'X2', type: 'text' }),
    ).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  });

  it.each([
    [{ objectType: 'contact', key: 'Bad Key', label: 'x', type: 'text' }],
    [{ objectType: 'contact', key: 'x', label: ' ', type: 'text' }],
    [{ objectType: 'contact', key: 'x', label: 'x', type: 'select' }],
    [{ objectType: 'contact', key: 'x', label: 'x', type: 'text', options: ['a'] }],
    [{ objectType: 'contact', key: 'x', label: 'x', type: 'select', options: ['a', 'a'] }],
    [{ objectType: 'lead', key: 'x', label: 'x', type: 'text' }],
    [{ objectType: 'contact', key: 'x', label: 'x', type: 'text', extra: true }],
  ])('rejects invalid definition %j', (input) => {
    const ctx = makeCtx();
    expect(() => defineCustomField(ctx, input as never)).toThrow(
      expect.objectContaining({ code: 'VALIDATION' }),
    );
  });

  describe('applyCustomValues', () => {
    function setup() {
      const ctx = makeCtx();
      defineCustomField(ctx, { objectType: 'contact', key: 'note', label: 'Note', type: 'text' });
      defineCustomField(ctx, {
        objectType: 'contact',
        key: 'score',
        label: 'Score',
        type: 'number',
      });
      defineCustomField(ctx, { objectType: 'contact', key: 'vip', label: 'VIP', type: 'boolean' });
      defineCustomField(ctx, { objectType: 'contact', key: 'born', label: 'Born', type: 'date' });
      defineCustomField(ctx, {
        objectType: 'contact',
        key: 'tier',
        label: 'Tier',
        type: 'select',
        options: ['gold', 'silver'],
      });
      return ctx;
    }

    it('accepts valid values of every type and removes nulls', () => {
      const ctx = setup();
      const values = applyCustomValues(
        ctx,
        'contact',
        { note: 'old' },
        {
          score: 4.5,
          vip: false,
          born: '2024-02-29',
          tier: 'gold',
          note: null,
        },
      );
      expect(values).toEqual({ score: 4.5, vip: false, born: '2024-02-29', tier: 'gold' });
      expect(applyCustomValues(ctx, 'contact', values, undefined)).toEqual(values);
    });

    it.each([
      ['note', 5],
      ['note', 'x'.repeat(10_001)],
      ['score', '5'],
      ['score', Number.POSITIVE_INFINITY],
      ['vip', 'yes'],
      ['born', '2023-02-29'],
      ['born', '03/12/2026'],
      ['born', 20260101],
      ['tier', 'bronze'],
      ['tier', 1],
      ['unknown', 'x'],
    ])('rejects %s = %j', (key, value) => {
      const ctx = setup();
      expect(() => applyCustomValues(ctx, 'contact', {}, { [key]: value })).toThrow(
        expect.objectContaining({ code: 'VALIDATION' }),
      );
    });

    it('enforces required fields', () => {
      const ctx = makeCtx();
      defineCustomField(ctx, {
        objectType: 'deal',
        key: 'source',
        label: 'Source',
        type: 'text',
        required: true,
      });
      expect(() => applyCustomValues(ctx, 'deal', {}, {})).toThrow(
        expect.objectContaining({ code: 'VALIDATION' }),
      );
      expect(applyCustomValues(ctx, 'deal', {}, { source: 'web' })).toEqual({ source: 'web' });
      expect(() => applyCustomValues(ctx, 'deal', { source: 'web' }, { source: null })).toThrow(
        expect.objectContaining({ code: 'VALIDATION' }),
      );
    });
  });
});

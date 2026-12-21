import { describe, expect, it } from 'vitest';
import {
  createCompany,
  createContact,
  createDeal,
  createForm,
  createPlaybook,
  defineCustomField,
  exportCsv,
  getCompany,
  getContact,
  getDeal,
  importContacts,
  importCustomFields,
  listCustomFields,
  mergeCompanies,
  mergeContacts,
  recordHistory,
  updateContact,
  updateDeal,
  type ObjectType,
} from '../src/index.js';
import { parseFormula } from '../src/crm/formula.js';
import { makeCtx, type TestCtx } from './helpers.js';

const run = (text: string, values: Record<string, number> = {}) =>
  parseFormula(text).run((k) => values[k] ?? null);

const number = (ctx: TestCtx, objectType: ObjectType, key: string, formula?: string) =>
  defineCustomField(ctx, {
    objectType,
    key,
    label: key,
    type: 'number',
    ...(formula === undefined ? {} : { formula }),
  });

describe('formulas', () => {
  it('works out sums in the usual order', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('(1 + 2) * 3')).toBe(9);
    expect(run('10 - 2 - 3')).toBe(5);
    expect(run('12 / 3 / 2')).toBe(2);
    expect(run('-{a} * -2 + .5', { a: 4 })).toBe(8.5);
    expect(run(' { seats } * {price} ', { seats: 3, price: 1.1 })).toBe(3.3);
    expect(run('0.1 + 0.2')).toBe(0.3);
    expect(parseFormula('{a} + {b} + {a}').fields).toEqual(['a', 'b']);
  });

  it('is empty when a value is missing or it divides by zero', () => {
    expect(run('{a} + 1')).toBeNull();
    expect(run('1 / {a}', { a: 0 })).toBeNull();
    expect(run('0 / {a}', { a: 0 })).toBeNull();
  });

  it('explains what is wrong with a formula', () => {
    const wrong: [string, RegExp][] = [
      ['', /stops too early/],
      ['1 +', /stops too early/],
      ['(1 + 2', /"\)" is missing/],
      ['1 2', /missing between/],
      ['* 2', /"\*" is in the wrong place/],
      ['1.2.3', /missing between/],
      ['process.exit()', /can't read "process/],
      ['{Seats}', /can't read/],
      ['2 ^ 3', /can't read "\^ 3"/],
    ];
    for (const [text, message] of wrong) expect(() => parseFormula(text), text).toThrow(message);
  });
});

describe('calculated fields', () => {
  it('fills in existing records, then follows every change', () => {
    const ctx = makeCtx();
    number(ctx, 'contact', 'seats');
    number(ctx, 'contact', 'price');
    const old = createContact(ctx, { email: 'a@x.com', custom: { seats: 2, price: 5 } });
    const bare = createContact(ctx, { email: 'b@x.com' });
    const def = number(ctx, 'contact', 'total', '{seats} * {price}');
    expect(def.formula).toBe('{seats} * {price}');
    expect(listCustomFields(ctx, 'contact').map((f) => f.formula)).toEqual(
      [null, null, '{seats} * {price}'].sort((a, b) => (a === null ? 0 : 1) - (b === null ? 0 : 1)),
    );
    expect(getContact(ctx, old.id).custom.total).toBe(10);
    expect(getContact(ctx, bare.id).custom).toEqual({});
    expect(recordHistory(ctx, { type: 'contact', id: old.id }).items).toEqual([]);

    expect(updateContact(ctx, old.id, { custom: { seats: 3 } }).custom.total).toBe(15);
    expect(updateContact(ctx, old.id, { custom: { price: null } }).custom).toEqual({ seats: 3 });
    expect(
      createContact(ctx, { email: 'c@x.com', custom: { seats: 1, price: 4 } }).custom.total,
    ).toBe(4);
  });

  it('cannot be typed into, by people, forms, call scripts or imports', () => {
    const ctx = makeCtx();
    number(ctx, 'contact', 'seats');
    number(ctx, 'contact', 'twice', '{seats} * 2');
    expect(() => createContact(ctx, { email: 'a@x.com', custom: { twice: 9 } })).toThrow(
      /custom.twice: is calculated from other fields/,
    );
    expect(importCustomFields(ctx, 'contacts')).toEqual(['seats']);
    const csv = 'Email,Seats,Twice\nd@x.com,4,999\n';
    expect(importContacts(ctx, csv).created).toBe(1);
    const saved = ctx.db.prepare('SELECT custom FROM contacts').get() as { custom: string };
    expect(JSON.parse(saved.custom)).toEqual({ seats: 4, twice: 8 });
    expect(() => importContacts(ctx, csv, { mapping: { Twice: 'custom.twice' } })).toThrow(
      /unknown field/,
    );
    expect(exportCsv(ctx, 'contacts').csv).toMatch(/twice[\s\S]*,8/);
    expect(() =>
      createForm(ctx, {
        id: 'f',
        name: 'F',
        fields: [
          { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
          { key: 't', label: 'T', type: 'text', saveTo: 'custom.twice' },
        ],
      }),
    ).toThrow(/calculated field/);
    expect(() =>
      createPlaybook(ctx, {
        name: 'P',
        questions: [{ key: 't', label: 'T', type: 'text', saveTo: 'custom.twice' }],
      }),
    ).toThrow(/unknown field/);
  });

  it('uses a deal amount in whole units', () => {
    const ctx = makeCtx();
    number(ctx, 'deal', 'share');
    const d = createDeal(ctx, { name: 'D', amount: 200.5, custom: { share: 0.1 } });
    number(ctx, 'deal', 'cut', '{amount} * {share}');
    expect(getDeal(ctx, d.id).custom.cut).toBe(20.05);
    expect(updateDeal(ctx, d.id, { amount: 100 }).custom.cut).toBe(10);
    expect(updateDeal(ctx, d.id, { name: 'E' }).custom.cut).toBe(10);
    expect(updateDeal(ctx, d.id, { amount: null }).custom.cut).toBeUndefined();
    expect(createDeal(ctx, { name: 'N', amount: 10, custom: { share: 1 } }).custom.cut).toBe(10);
  });

  it('works itself out again after a merge', () => {
    const ctx = makeCtx();
    for (const type of ['contact', 'company'] as const) {
      number(ctx, type, 'a');
      number(ctx, type, 'b');
      number(ctx, type, 'both', '{a} + {b}');
    }
    const one = createContact(ctx, { email: 'a@x.com', custom: { a: 1 } });
    const two = createContact(ctx, { email: 'b@x.com', custom: { a: 5, b: 2 } });
    expect(mergeContacts(ctx, one.id, two.id).custom).toEqual({ a: 1, b: 2, both: 3 });
    const x = createCompany(ctx, { name: 'X', custom: { a: 1 } });
    const y = createCompany(ctx, { name: 'Y', custom: { a: 5, b: 2 } });
    mergeCompanies(ctx, x.id, y.id);
    expect(getCompany(ctx, x.id).custom).toEqual({ a: 1, b: 2, both: 3 });
  });

  it('only accepts formulas that can work', () => {
    const ctx = makeCtx();
    number(ctx, 'contact', 'seats');
    number(ctx, 'contact', 'twice', '{seats} * 2');
    defineCustomField(ctx, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
    const wrong: [string, RegExp][] = [
      ['{nope} + 1', /no contact field called "nope"/],
      ['{amount} + 1', /no contact field called "amount"/],
      ['{me} + 1', /no contact field called "me"/],
      ['{plan} + 1', /"Plan" is not a number field/],
      ['{twice} + 1', /"twice" is itself calculated/],
      ['1 + 1', /use at least one field/],
      ['{seats} +', /stops too early/],
    ];
    for (const [f, message] of wrong)
      expect(() => number(ctx, 'contact', 'me', f)).toThrow(message);
    const base = { objectType: 'contact', key: 'x', label: 'X', formula: '{seats}' } as const;
    expect(() => defineCustomField(ctx, { ...base, type: 'text' })).toThrow(/is a number/);
    expect(() => defineCustomField(ctx, { ...base, type: 'number', required: true })).toThrow(
      /cannot be required/,
    );
    expect(listCustomFields(ctx, 'contact')).toHaveLength(3);
  });
});

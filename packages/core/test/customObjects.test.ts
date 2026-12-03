import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import {
  addObjectField,
  archiveRecord,
  contactRecords,
  createRecord,
  defineObject,
  deleteObject,
  deleteRecord,
  getObject,
  getRecord,
  listObjects,
  listRecords,
  removeObjectField,
  updateRecord,
} from '../src/crm/customObjects.js';
import { isSamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import { makeCtx } from './helpers.js';

function err(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error('expected an error');
}

function setup() {
  const ctx = makeCtx();
  const pet = defineObject(ctx, {
    key: 'pet',
    label: 'Pet',
    fields: [
      { key: 'species', label: 'Species', type: 'select', options: ['cat', 'dog'], required: true },
      { key: 'born', label: 'Born', type: 'date' },
      { key: 'weight', label: 'Weight (kg)', type: 'number' },
      { key: 'insured', label: 'Insured', type: 'boolean' },
    ],
  });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  return { ctx, pet, ann };
}

describe('custom objects', () => {
  it('defines kinds of record with their own fields', () => {
    const { ctx, pet } = setup();
    expect(pet).toMatchObject({ key: 'pet', label: 'Pet', plural: 'Pets' });
    expect(pet.fields[0]).toEqual({
      key: 'species',
      label: 'Species',
      type: 'select',
      options: ['cat', 'dog'],
      required: true,
    });
    const car = defineObject(ctx, { key: 'vehicle', label: 'Car', plural: 'Cars' });
    expect(listObjects(ctx).map((o) => o.plural)).toEqual(['Cars', 'Pets']);
    expect(getObject(ctx, car.id).key).toBe('vehicle');
    expect(err(() => defineObject(ctx, { key: 'pet', label: 'Pet' })).code).toBe('CONFLICT');
    expect(err(() => defineObject(ctx, { key: 'contact', label: 'X' })).message).toContain(
      'already uses',
    );
    expect(err(() => defineObject(ctx, { key: 'Bad Key', label: 'X' })).code).toBe('VALIDATION');
    expect(
      err(() =>
        defineObject(ctx, {
          key: 'twin',
          label: 'Twin',
          fields: [
            { key: 'a', label: 'A', type: 'text' },
            { key: 'a', label: 'A', type: 'text' },
          ],
        }),
      ).message,
    ).toContain('unique');
    for (const field of [
      { key: 'x', label: 'X', type: 'select' as const },
      { key: 'x', label: 'X', type: 'text' as const, options: ['a'] },
      { key: 'x', label: 'X', type: 'select' as const, options: ['a', 'a'] },
    ]) {
      expect(err(() => addObjectField(ctx, 'vehicle', field)).code).toBe('VALIDATION');
    }
    expect(
      addObjectField(ctx, 'vehicle', { key: 'plate', label: 'Plate', type: 'text' }).fields,
    ).toHaveLength(1);
    expect(
      err(() => addObjectField(ctx, 'vehicle', { key: 'plate', label: 'P', type: 'text' })).code,
    ).toBe('CONFLICT');
    deleteObject(ctx, 'vehicle');
    expect(err(() => getObject(ctx, 'vehicle')).code).toBe('NOT_FOUND');
  });

  it('keeps records linked to customers, checked against their fields', () => {
    const { ctx, ann } = setup();
    const co = createCompany(ctx, { name: 'Vet Co' });
    const deal = createDeal(ctx, { name: 'Check-up plan' });
    const tom = createRecord(ctx, 'pet', {
      name: 'Tom',
      contactId: ann.id,
      values: { species: 'cat', born: '2020-04-01', weight: 4.5, insured: true },
    });
    expect(tom).toMatchObject({
      object: 'pet',
      name: 'Tom',
      contactId: ann.id,
      companyId: null,
      values: { species: 'cat', born: '2020-04-01', weight: 4.5, insured: true },
      archivedAt: null,
    });
    expect(contactTimeline(ctx, ann.id).items[0]).toMatchObject({
      type: 'custom.pet.created',
      properties: { recordId: tom.id, name: 'Tom' },
    });
    // Unlinked records add nothing to anyone's timeline.
    const stray = createRecord(ctx, 'pet', { name: 'Stray', values: { species: 'dog' } });
    expect(stray.contactId).toBeNull();

    const bad = err(() =>
      createRecord(ctx, 'pet', {
        name: 'Rex',
        values: { species: 'fish', born: '2020-02-30', colour: 'red' },
      }),
    );
    expect(bad.message).toBe(
      'Invalid pet fields: species: expected a valid select; born: expected a valid date; colour: no such field',
    );
    expect(err(() => createRecord(ctx, 'pet', { name: 'Rex' })).message).toContain(
      'species: is required',
    );
    expect(
      err(() => createRecord(ctx, 'pet', { name: ' ', values: { species: 'dog' } })).code,
    ).toBe('VALIDATION');
    expect(
      err(() =>
        createRecord(ctx, 'pet', { name: 'Rex', values: { species: 'dog' }, contactId: 'nope' }),
      ).code,
    ).toBe('NOT_FOUND');
    expect(
      err(() =>
        createRecord(ctx, 'pet', { name: 'Rex', values: { species: 'dog' }, companyId: 'nope' }),
      ).message,
    ).toContain('Company');
    expect(
      err(() =>
        createRecord(ctx, 'pet', { name: 'Rex', values: { species: 'dog' }, dealId: 'nope' }),
      ).message,
    ).toContain('Deal');

    ctx.advance(1000);
    const updated = updateRecord(ctx, tom.id, {
      values: { weight: 5, insured: null },
      companyId: co.id,
      dealId: deal.id,
    });
    expect(updated.values).toEqual({ species: 'cat', born: '2020-04-01', weight: 5 });
    expect(updated).toMatchObject({
      name: 'Tom',
      companyId: co.id,
      dealId: deal.id,
      contactId: ann.id,
    });
    expect(contactTimeline(ctx, ann.id).items[0]?.type).toBe('custom.pet.updated');
    expect(updateRecord(ctx, tom.id, { name: 'Thomas', contactId: null }).contactId).toBeNull();
    expect(err(() => updateRecord(ctx, tom.id, { values: { species: null } })).message).toContain(
      'is required',
    );
    expect(err(() => getRecord(ctx, 'nope')).code).toBe('NOT_FOUND');
  });

  it('finds, archives and deletes records, and changes fields safely', () => {
    const { ctx, ann } = setup();
    for (const [name, species] of [
      ['Tom', 'cat'],
      ['Rex', 'dog'],
      ['Felix', 'cat'],
      ['Ben 100%', 'dog'],
    ] as const) {
      createRecord(ctx, 'pet', { name, contactId: ann.id, values: { species } });
    }
    const names = (f: Parameters<typeof listRecords>[2]) =>
      listRecords(ctx, 'pet', f).items.map((r) => r.name);
    expect(names({})).toEqual(['Ben 100%', 'Felix', 'Rex', 'Tom']);
    expect(names({ where: { species: 'cat' } })).toEqual(['Felix', 'Tom']);
    expect(names({ search: 'e' })).toEqual(['Ben 100%', 'Felix', 'Rex']);
    expect(names({ search: '100%' })).toEqual(['Ben 100%']);
    expect(names({ contactId: ann.id, companyId: 'none', dealId: 'none' })).toEqual([]);
    const first = listRecords(ctx, 'pet', { limit: 2 });
    expect(first.items.map((r) => r.name)).toEqual(['Ben 100%', 'Felix']);
    expect(names({ limit: 2, after: first.nextCursor ?? '' })).toEqual(['Rex', 'Tom']);
    expect(listRecords(ctx, 'pet', { limit: 4 }).nextCursor).toBeNull();
    expect(err(() => listRecords(ctx, 'pet', { limit: 0 })).code).toBe('VALIDATION');
    expect(err(() => listRecords(ctx, 'pet', { where: { "x') OR 1 --": 1 } })).message).toContain(
      'no field',
    );
    addObjectField(ctx, 'pet', { key: 'chipped', label: 'Chipped', type: 'boolean' });
    const rex = listRecords(ctx, 'pet', { search: 'Rex' }).items[0];
    updateRecord(ctx, rex?.id ?? '', { values: { chipped: true } });
    expect(names({ where: { chipped: true } })).toEqual(['Rex']);
    expect(
      err(() =>
        addObjectField(ctx, 'pet', { key: 'owner', label: 'Owner', type: 'text', required: true }),
      ).message,
    ).toContain('add it as optional');

    archiveRecord(ctx, rex?.id ?? '');
    expect(names({})).toEqual(['Ben 100%', 'Felix', 'Tom']);
    expect(names({ includeArchived: true })).toHaveLength(4);
    expect(contactRecords(ctx, ann.id).map((r) => r.name)).toEqual(['Ben 100%', 'Felix', 'Tom']);

    const pet = removeObjectField(ctx, 'pet', 'species');
    expect(pet.fields.map((f) => f.key)).toEqual(['born', 'weight', 'insured', 'chipped']);
    expect(getRecord(ctx, rex?.id ?? '').values).toEqual({ chipped: true });
    expect(err(() => removeObjectField(ctx, 'pet', 'species')).code).toBe('NOT_FOUND');

    expect(
      err(() => {
        deleteObject(ctx, 'pet');
      }).message,
    ).toContain('4 Pets');
    for (const r of listRecords(ctx, 'pet', { includeArchived: true }).items)
      deleteRecord(ctx, r.id);
    expect(
      err(() => {
        deleteRecord(ctx, 'gone');
      }).code,
    ).toBe('NOT_FOUND');
    deleteObject(ctx, 'pet');
    expect(listObjects(ctx)).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  contactForEmail,
  createCompany,
  createContact,
  createUser,
  deleteTerritory,
  getCompany,
  getContact,
  listTerritories,
  mergeContacts,
  orderTerritories,
  previewReapply,
  previewTerritory,
  reapplyTerritories,
  saveLeadRotation,
  saveTerritory,
  setUserDisabled,
  updateContact,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const person = (name: string) =>
    createUser(ctx, {
      email: `${name.toLowerCase()}@x.com`,
      name,
      role: 'owner',
      password: 'correct horse battery',
    }).id;
  return { ctx, ana: person('Ana'), bo: person('Bo') };
}

describe('territories', () => {
  it('gives new companies and contacts the owner of the first one that fits', () => {
    const { ctx, ana, bo } = setup();
    const london = saveTerritory(ctx, {
      name: 'London',
      ownerId: ana,
      rules: { countries: ['UK'], postcodes: ['SW1', 'e'] },
    });
    const uk = saveTerritory(ctx, { name: 'UK', ownerId: bo, rules: { countries: ['GB'] } });
    const make = (name: string, o: object) => createCompany(ctx, { name, ...o });
    const inLondon = make('A', { country: 'United Kingdom', postcode: 'sw 1a 1aa' });
    expect(inLondon.ownerId).toBe(ana);
    expect(make('B', { country: 'gb', postcode: 'M1' }).ownerId).toBe(bo);
    expect(make('C', { country: 'France' }).ownerId).toBeNull();
    expect(make('D', { country: 'GB', ownerId: null }).ownerId).toBeNull();
    expect(make('E', { country: 'GB', ownerId: ana }).ownerId).toBe(ana);

    // A person uses their own address, or else their company's.
    const at = { companyId: inLondon.id };
    expect(createContact(ctx, { email: 'a@a.example', ...at }).ownerId).toBe(ana);
    expect(createContact(ctx, { email: 'b@a.example', country: 'GB', ...at }).ownerId).toBe(bo);

    orderTerritories(ctx, [uk.id, london.id]);
    expect(make('F', { country: 'UK', postcode: 'SW1' }).ownerId).toBe(bo);
    expect(() => orderTerritories(ctx, [uk.id])).toThrow('look at the list again');
    // Someone who can no longer sign in is passed over.
    setUserDisabled(ctx, bo, true);
    expect(make('G', { country: 'UK', postcode: 'SW1' }).ownerId).toBe(ana);
    deleteTerritory(ctx, uk.id);
    expect(listTerritories(ctx).map((t) => t.name)).toEqual(['London']);
    expect(() => {
      deleteTerritory(ctx, uk.id);
    }).toThrow('not found');
  });

  it('comes before sharing leads out in turn', () => {
    const { ctx, ana, bo } = setup();
    saveLeadRotation(ctx, { userIds: [bo] });
    createCompany(ctx, { name: 'Big', domain: 'big.example', employees: 500, industry: 'Retail' });
    saveTerritory(ctx, { name: 'Large', ownerId: ana, rules: { minEmployees: 100 } });
    saveTerritory(ctx, {
      name: 'Small shops',
      ownerId: bo,
      rules: { maxEmployees: 10, industries: ['retail'], regions: ['Kent'] },
    });
    expect(contactForEmail(ctx, 'jo@big.example').ownerId).toBe(ana);
    expect(contactForEmail(ctx, 'jo@elsewhere.example').ownerId).toBe(bo);
    expect(
      createCompany(ctx, { name: 'S', employees: 3, industry: ' RETAIL', region: 'kent' }).ownerId,
    ).toBe(bo);
  });

  it('shows what reapplying would change before changing it', () => {
    const { ctx, ana, bo } = setup();
    const co = createCompany(ctx, { name: 'Shop', country: 'US', ownerId: bo });
    const p = createContact(ctx, { firstName: 'Pat', companyId: co.id });
    const rules = { countries: ['usa'] };
    expect(previewTerritory(ctx, rules)).toMatchObject({
      contacts: 1,
      companies: 1,
      sample: [{ name: 'Shop' }, { name: 'Pat' }],
    });
    saveTerritory(ctx, { name: 'US', ownerId: ana, rules });
    const plan = previewReapply(ctx);
    expect(plan.total).toBe(2);
    expect(plan.changes[0]).toEqual({
      type: 'company',
      id: co.id,
      name: 'Shop',
      ownerId: bo,
      newOwnerId: ana,
      territory: 'US',
    });
    expect(getCompany(ctx, co.id).ownerId).toBe(bo);
    expect(() => reapplyTerritories(ctx, { expected: 1 })).toThrow('Something changed');
    expect(previewReapply(ctx, { unownedOnly: true }).total).toBe(1);
    expect(reapplyTerritories(ctx, { unownedOnly: true, expected: 1 })).toEqual({ changed: 1 });
    expect([getContact(ctx, p.id).ownerId, getCompany(ctx, co.id).ownerId]).toEqual([ana, bo]);
    expect(reapplyTerritories(ctx, { expected: 1 })).toEqual({ changed: 1 });
    expect(getCompany(ctx, co.id).ownerId).toBe(ana);
  });

  it('refuses empty or upside-down rules and double names', () => {
    const { ctx, ana } = setup();
    const save = (rules: object, name = 'T') => saveTerritory(ctx, { name, ownerId: ana, rules });
    expect(() => save({})).toThrow('at least one thing');
    expect(() => save({ minEmployees: 9, maxEmployees: 1 })).toThrow('bigger than');
    const t = save({ regions: ['Kent'] });
    expect(() => save({ regions: ['Kent'] })).toThrow('already a territory');
    expect(
      saveTerritory(ctx, { name: 'T', ownerId: ana, rules: { regions: ['Essex'] } }, t.id).rules
        .regions,
    ).toEqual(['Essex']);
  });

  it('keeps one whole address when two contacts are merged', () => {
    const { ctx } = setup();
    const a = createContact(ctx, { email: 'a@x.example' });
    const b = createContact(ctx, { email: 'b@x.example', country: 'GB', postcode: 'E1' });
    expect(mergeContacts(ctx, a.id, b.id)).toMatchObject({ country: 'GB', postcode: 'E1' });
    expect(updateContact(ctx, a.id, { postcode: '' }).postcode).toBeNull();
  });
});

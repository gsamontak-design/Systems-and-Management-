import { describe, expect, it } from 'vitest';
import {
  contactForEmail,
  createCompany,
  createContact,
  defineCustomField,
  getEntryRules,
  importCompanies,
  importContacts,
  saveEntryRules,
  updateCompany,
  updateContact,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

const code = expect.objectContaining({ code: 'VALIDATION' }) as Error;

describe('entry rules', () => {
  it('needs the chosen details before a contact gets a status', () => {
    const ctx = makeCtx();
    const field = defineCustomField(ctx, {
      objectType: 'contact',
      key: 'budget',
      label: 'Budget',
      type: 'number',
    });
    expect(getEntryRules(ctx)).toEqual({ contact: {}, company: [] });
    saveEntryRules(ctx, {
      contact: { sales_qualified: ['phone', 'custom.budget', 'phone'], lead: [] },
      company: [],
    });
    expect(getEntryRules(ctx).contact).toEqual({ sales_qualified: ['phone', 'custom.budget'] });
    const jo = createContact(ctx, { email: 'jo@x.example' });
    const message = 'Before a contact is saved as "sales qualified", fill in: phone, Budget';
    expect(() => updateContact(ctx, jo.id, { lifecycleStage: 'sales_qualified' })).toThrow(message);
    expect(() =>
      createContact(ctx, { email: 'k@x.example', lifecycleStage: 'sales_qualified' }),
    ).toThrow(code);
    const ok = { lifecycleStage: 'sales_qualified', phone: '+12025550123', custom: { budget: 0 } };
    updateContact(ctx, jo.id, ok as object);
    // Later changes may not empty what is needed.
    expect(() => updateContact(ctx, jo.id, { phone: null })).toThrow('fill in: phone');
    // A deleted field can't be filled in, so it is no longer asked for.
    ctx.db.prepare('DELETE FROM custom_field_defs WHERE id = ?').run(field.id);
    expect(updateContact(ctx, jo.id, { firstName: 'Jo' }).firstName).toBe('Jo');
  });

  it('never blocks editing records from before the rule, or people who arrive by themselves', () => {
    const ctx = makeCtx();
    const jo = createContact(ctx, { email: 'jo@x.example' });
    saveEntryRules(ctx, { contact: { subscriber: ['firstName'] }, company: ['country'] });
    expect(updateContact(ctx, jo.id, { source: 'fair' }).source).toBe('fair');
    expect(contactForEmail(ctx, 'new@x.example').firstName).toBeNull();
    expect(() => createContact(ctx, { email: 'k@x.example' })).toThrow('fill in: first name');
  });

  it('needs the chosen details on every company', () => {
    const ctx = makeCtx();
    const old = createCompany(ctx, { name: 'Old' });
    saveEntryRules(ctx, { contact: {}, company: ['industry', 'employees'] });
    expect(() => createCompany(ctx, { name: 'New' })).toThrow(
      'Before a company is saved, fill in: industry, number of people',
    );
    expect(updateCompany(ctx, old.id, { name: 'Older' }).name).toBe('Older');
    const full = createCompany(ctx, { name: 'Full', industry: 'Retail', employees: 0 });
    expect(() => updateCompany(ctx, full.id, { industry: null })).toThrow('fill in: industry');
  });

  it('reports the rows an import could not save', () => {
    const ctx = makeCtx();
    saveEntryRules(ctx, { contact: { customer: ['phone'] }, company: ['country'] });
    const people = importContacts(
      ctx,
      'email,stage,phone\na@x.example,customer,\nb@x.example,customer,+12025550123\n',
    );
    expect(people).toMatchObject({ created: 1, failed: 1, errors: [{ line: 2 }] });
    expect(people.errors[0]?.message).toContain('fill in: phone');
    const companies = importCompanies(ctx, 'name,country\nA,\nB,France\n');
    expect(companies).toMatchObject({ created: 1, failed: 1, errors: [{ line: 2 }] });
  });

  it('refuses fields and statuses that do not exist', () => {
    const ctx = makeCtx();
    expect(() => saveEntryRules(ctx, { contact: {}, company: ['custom.nope'] })).toThrow(
      'no company field called nope',
    );
    expect(() => saveEntryRules(ctx, { contact: { vip: ['phone'] }, company: [] })).toThrow(code);
  });
});

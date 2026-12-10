import { describe, expect, it } from 'vitest';
import { createCompany, setCompanyArchived, updateCompany } from '../src/crm/companies.js';
import { createContact, setContactArchived, updateContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { createDeal, moveDeal, setDealArchived, updateDeal } from '../src/crm/deals.js';
import { mergeCompanies, mergeContacts } from '../src/crm/duplicates.js';
import { recordHistory } from '../src/crm/history.js';
import { importContacts } from '../src/crm/import.js';
import { createPipeline } from '../src/crm/pipelines.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function team() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const add = (name: string) =>
    createUser(asSam, {
      email: `${name.toLowerCase()}@bloom.example`,
      name,
      role: 'staff',
      password: PW,
    });
  return { ctx, asSam, sam, ana: add('Ana'), ben: add('Ben') };
}

const shown = (ctx: Ctx, type: 'contact' | 'company' | 'deal', id: string) =>
  recordHistory(ctx, { type, id }).items.map(
    (c) => `${c.label}: ${c.from ?? '-'} > ${c.to ?? '-'} by ${c.changedByName}`,
  );

describe('field history', () => {
  it('records who changed which contact field, newest first, but not creating', () => {
    const { ctx, asSam, ana, ben } = team();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'shoe',
      label: 'Shoe size',
      type: 'number',
    });
    const c = createContact(asSam, { email: 'kai@mail.example', ownerId: ana.id });
    expect(shown(ctx, 'contact', c.id)).toEqual([]);
    ctx.advance(1000);
    updateContact(asSam, c.id, { ownerId: ben.id, custom: { shoe: 42 } });
    ctx.advance(1000);
    updateContact(asSam, c.id, { ownerId: ben.id }); // no change, nothing logged
    updateContact({ ...ctx, actor: { kind: 'mcp', id: ana.id, name: 'Claude for Ana' } }, c.id, {
      lifecycleStage: 'sales_qualified',
    });
    updateContact({ ...ctx, origin: { workflowId: 'w', enrollmentId: 'e' } }, c.id, {
      firstName: 'Kai',
    });
    setContactArchived(ctx, c.id, true);
    importContacts(asSam, 'email,phone\nkai@mail.example,4155550100');
    expect(shown(ctx, 'contact', c.id)).toEqual([
      'Phone: - > 4155550100 by Import by Sam',
      'Archived: No > Yes by SAM',
      'First name: - > Kai by Automation',
      'Stage: subscriber > sales qualified by Claude for Ana',
      'Shoe size: - > 42 by Sam',
      'Owner: Ana > Ben by Sam',
    ]);
    const owner = recordHistory(ctx, { type: 'contact', id: c.id }).items.at(-1);
    expect(owner).toMatchObject({ field: 'ownerId', changedBy: expect.any(String) as string });
    const first = recordHistory(ctx, { type: 'contact', id: c.id, limit: 2 });
    expect(first.items).toHaveLength(2);
    const next = recordHistory(ctx, {
      type: 'contact',
      id: c.id,
      limit: 10,
      after: first.nextCursor ?? '',
    });
    expect(next.items.map((i) => i.label)).toEqual(['First name', 'Stage', 'Shoe size', 'Owner']);
    expect(next.nextCursor).toBeNull();
  });

  it('records company and deal changes, including stage moves and archiving', () => {
    const { ctx, asSam, ana } = team();
    const co = createCompany(asSam, { name: 'Acme' });
    updateCompany(asSam, co.id, { domain: 'acme.example', ownerId: ana.id });
    setCompanyArchived(asSam, co.id, true);
    setCompanyArchived(asSam, co.id, true); // already archived: nothing new
    expect(shown(ctx, 'company', co.id)).toEqual([
      'Archived: No > Yes by Sam',
      'Owner: - > Ana by Sam',
      'Website: - > acme.example by Sam',
    ]);

    const p = createPipeline(ctx, {
      name: 'Sales',
      stages: [{ name: 'New' }, { name: 'Won', outcome: 'won' }, { name: 'Lost', outcome: 'lost' }],
    });
    const d = createDeal(asSam, { name: 'Big one', pipelineId: p.id, amount: 100 });
    updateDeal(asSam, d.id, { amount: 250.5, companyId: co.id });
    moveDeal(asSam, d.id, p.stages[1]?.id ?? '', 'Good fit');
    setDealArchived(asSam, d.id, true);
    expect(shown(ctx, 'deal', d.id)).toEqual([
      'Archived: No > Yes by Sam',
      'Reason: - > Good fit by Sam',
      'Stage: New > Won by Sam',
      'Company: - > Acme by Sam',
      'Amount: $100.00 > $250.50 by Sam',
    ]);
  });

  it('moves history on merge and removes it when a person is erased', () => {
    const { ctx, asSam, ana } = team();
    const keep = createContact(asSam, { email: 'kai@mail.example' });
    const dup = createContact(asSam, { email: 'kai@work.example', phone: '4155550100' });
    updateContact(asSam, dup.id, { ownerId: ana.id });
    mergeContacts(asSam, keep.id, dup.id);
    expect(shown(ctx, 'contact', keep.id)).toEqual([
      'Phone: - > 4155550100 by Sam',
      'Owner: - > Ana by Sam',
    ]);
    expect(exportContactData(ctx, keep.id).fieldHistory).toHaveLength(2);
    eraseContact(asSam, keep.id, 'kai@mail.example');
    expect(recordHistory(ctx, { type: 'contact', id: keep.id }).items).toEqual([]);

    const a = createCompany(asSam, { name: 'Acme' });
    const b = createCompany(asSam, { name: 'Acme Inc', industry: 'Tools' });
    updateCompany(asSam, b.id, { name: 'Acme Ltd' });
    mergeCompanies(asSam, a.id, b.id);
    expect(shown(ctx, 'company', a.id)).toEqual([
      'Industry: - > Tools by Sam',
      'Name: Acme Inc > Acme Ltd by Sam',
    ]);
  });
});

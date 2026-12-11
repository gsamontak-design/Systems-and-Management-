import { describe, expect, it } from 'vitest';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { mergeCompanies, mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import {
  assetTickets,
  checkAssetRenewals,
  createAsset,
  deleteAsset,
  getAsset,
  linkTicketAsset,
  listAssets,
  updateAsset,
} from '../src/service/assets.js';
import { createTicket, getTicket, mergeTickets } from '../src/service/tickets.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

describe('equipment', () => {
  it('adds, finds, changes and deletes equipment', () => {
    const ctx = makeCtx();
    const co = createCompany(ctx, { name: 'Bloom Ltd' });
    const ann = createContact(ctx, {
      email: 'ann@bloom.example',
      firstName: 'Ann',
      companyId: co.id,
    });
    const laptop = createAsset(ctx, {
      name: 'Ann’s laptop',
      kind: 'laptop',
      serial: 'SN-123',
      contactId: ann.id,
      purchasedOn: '2025-01-10',
    });
    // The person's company comes with them.
    expect(laptop).toMatchObject({
      kind: 'laptop',
      status: 'active',
      companyId: co.id,
      companyName: 'Bloom Ltd',
      contactName: 'Ann',
      renewsOn: null,
    });
    const server = createAsset(ctx, { name: 'Office server', companyId: co.id });
    expect(server.kind).toBe('other');
    createAsset(ctx, { name: 'Spare', status: 'retired' });
    expect(listAssets(ctx).map((a) => a.name)).toEqual(['Ann’s laptop', 'Office server', 'Spare']);
    expect(listAssets(ctx, { companyId: co.id })).toHaveLength(2);
    expect(listAssets(ctx, { contactId: ann.id })).toEqual([laptop]);
    expect(listAssets(ctx, { status: 'retired' }).map((a) => a.name)).toEqual(['Spare']);
    expect(listAssets(ctx, { search: 'sn-1' })).toEqual([laptop]);
    expect(listAssets(ctx, { search: 'server' })).toEqual([server]);
    const changed = updateAsset(ctx, laptop.id, { status: 'in_repair', serial: null });
    expect(changed).toMatchObject({ status: 'in_repair', serial: null, name: 'Ann’s laptop' });
    expect(() => createAsset(ctx, { name: ' ' })).toThrow();
    expect(() => createAsset(ctx, { name: 'X', renewsOn: '31/12/2026' })).toThrow();
    expect(() => createAsset(ctx, { name: 'X', companyId: 'nope' })).toThrow(/not found/);
    expect(() => updateAsset(ctx, laptop.id, { status: 'lost' as 'retired' })).toThrow();
    deleteAsset(ctx, server.id);
    expect(() => getAsset(ctx, server.id)).toThrow(/Equipment .* was not found/);
  });

  it('links tickets to equipment, and keeps the link when tickets merge', () => {
    const ctx = makeCtx();
    const a = createAsset(ctx, { name: 'Printer' });
    const t1 = createTicket(ctx, { subject: 'Paper jam' });
    const t2 = createTicket(ctx, { subject: 'Paper jam again' });
    expect(t1.assetId).toBeNull();
    expect(linkTicketAsset(ctx, t2.id, a.id).assetId).toBe(a.id);
    expect(assetTickets(ctx, a.id).map((t) => t.id)).toEqual([t2.id]);
    mergeTickets(ctx, t1.id, t2.id);
    expect(getTicket(ctx, t1.id).assetId).toBe(a.id);
    expect(linkTicketAsset(ctx, t1.id, null).assetId).toBeNull();
    expect(() => linkTicketAsset(ctx, t1.id, 'nope')).toThrow(/not found/);
    linkTicketAsset(ctx, t1.id, a.id);
    deleteAsset(ctx, a.id);
    expect(getTicket(ctx, t1.id).assetId).toBeNull();
  });

  it('moves with merged contacts and companies, and stays when a person is erased', () => {
    const ctx = makeCtx();
    const c1 = createCompany(ctx, { name: 'One' });
    const c2 = createCompany(ctx, { name: 'Two' });
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const ann2 = createContact(ctx, { email: 'ann2@x.example' });
    const a = createAsset(ctx, { name: 'Phone', companyId: c2.id, contactId: ann2.id });
    mergeContacts(ctx, ann.id, ann2.id);
    mergeCompanies(ctx, c1.id, c2.id);
    expect(getAsset(ctx, a.id)).toMatchObject({ contactId: ann.id, companyId: c1.id });
    expect(exportContactData(ctx, ann.id).equipment).toEqual([
      expect.objectContaining({ id: a.id }),
    ]);
    eraseContact(ctx, ann.id, 'ann@x.example');
    expect(getAsset(ctx, a.id)).toMatchObject({ contactId: null, companyId: c1.id });
  });

  it('warns once per renewal date when a warranty or licence runs out within 30 days', () => {
    const ctx = makeCtx(); // 2026-12-03
    createFirstOwner(ctx, {
      email: 'sam@x.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const co = createCompany(ctx, { name: 'Bloom Ltd' });
    const ann = createContact(ctx, { email: 'ann@x.example', firstName: 'Ann' });
    const licence = createAsset(ctx, {
      name: 'Office licence',
      companyId: co.id,
      renewsOn: '2026-12-20',
    });
    createAsset(ctx, { name: 'Laptop', contactId: ann.id, renewsOn: '2027-02-01' });
    createAsset(ctx, { name: 'Old', renewsOn: '2026-12-10', status: 'retired' });
    createAsset(ctx, { name: 'Gone', renewsOn: '2026-11-01' });
    expect(checkAssetRenewals(ctx)).toBe(1);
    expect(checkAssetRenewals(ctx)).toBe(0);
    ctx.advance(40 * DAY);
    expect(checkAssetRenewals(ctx)).toBe(1); // the laptop
    // A new date warns again.
    updateAsset(ctx, licence.id, { renewsOn: '2027-01-20' });
    expect(checkAssetRenewals(ctx)).toBe(1);
    const owner = ctx.db.prepare('SELECT id FROM users').get() as { id: string };
    const texts = listNotifications(ctx, owner.id).items.map((n) => n.text);
    expect(texts).toContain('Office licence for Bloom Ltd runs out on 2026-12-20');
    expect(texts).toContain('Laptop for Ann runs out on 2027-02-01');
  });
});

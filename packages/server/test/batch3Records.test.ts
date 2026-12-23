import { describe, expect, it } from 'vitest';
import {
  aiTools,
  contactLinks,
  createContact,
  createUser,
  customerMap,
  getContact,
  getUser,
  linkContacts,
  seenBy,
  setPlace,
  setUserAccess,
  updateContact,
} from '@sam/core';
import { createBackground } from '../src/connections.js';
import { roleAllows } from '../src/limited.js';
import { OPERATIONS } from '../src/api.js';
import { owner, teammate } from './kit.js';

interface Id {
  id: string;
}

describe('records, links and the map over the app API', () => {
  it('previews a restore, brings back only what was chosen, and undoes it', async () => {
    const { ctx, ok, base } = await owner();
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
    ctx.advance(1000);
    const at = ctx.now().toISOString();
    ctx.advance(1000);
    updateContact({ ...ctx, importing: true }, ann.id, { firstName: 'Oops', lastName: 'Oops' });
    const wanted = { type: 'contact', changedBy: 'import', at };
    const plan = await ok<{ items: { key: string }[]; seen: string }>('previewRestore', wanted);
    expect(plan.items).toHaveLength(2);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('previewRestore', wanted)).toBe(403);
    expect(await staff('restoreRecords', wanted)).toBe(403);
    ctx.advance(1000);
    const done = await ok<{ restored: number; undo: Record<string, unknown> }>('restoreRecords', {
      ...wanted,
      only: [`${ann.id}:firstName`],
      seen: plan.seen,
    });
    expect(done.restored).toBe(1);
    expect(getContact(ctx, ann.id)).toMatchObject({ firstName: 'Ann', lastName: 'Oops' });
    await ok('restoreRecords', done.undo);
    expect(getContact(ctx, ann.id).firstName).toBe('Oops');
  });

  it('links people and own records, with their own kinds, and tells the AI', async () => {
    const { ctx, ok, base } = await owner();
    const [a, b] = ['Ann', 'Bob'].map((firstName) => createContact(ctx, { firstName }));
    const kind = await ok<Id>('addLinkKind', { fromLabel: 'Landlord', toLabel: 'Tenant' });
    const link = { contactId: a?.id, otherId: b?.id, kindId: kind.id, otherIsFrom: true };
    const [made] = await ok<(Id & { label: string })[]>('linkContacts', link);
    expect(made?.label).toBe('Landlord');
    expect(await ok('contactLinks', { contactId: b?.id })).toMatchObject([{ label: 'Tenant' }]);
    expect(await ok('unlinkContacts', { contactId: b?.id, linkId: made?.id })).toEqual([]);
    expect(await ok<Id[]>('deleteLinkKind', { id: kind.id })).toEqual(await ok('linkKinds'));

    for (const [key, label] of [
      ['pet', 'Pet'],
      ['visit', 'Visit'],
    ]) {
      await ok('defineObject', { object: { key, label } });
    }
    const relation = {
      object: 'visit',
      to: 'pet',
      label: 'Seen',
      otherLabel: 'Visits',
      many: true,
    };
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('addRelation', relation)).toBe(403);
    const [r] = await ok<Id[]>('addRelation', relation);
    const rex = await ok<Id>('createRecord', { object: 'pet', record: { name: 'Rex' } });
    const visit = await ok<Id>('createRecord', { object: 'visit', record: { name: 'Monday' } });
    await ok('setRecordLink', {
      recordId: rex.id,
      relationId: r?.id,
      otherId: visit.id,
      outward: false,
      linked: true,
    });
    expect(await ok('relatedRecords', { recordId: visit.id })).toMatchObject([
      { label: 'Seen', records: [{ name: 'Rex' }] },
    ]);
    expect(
      await ok('records', { object: 'visit', filter: { linkedTo: rex.id, relationId: r?.id } }),
    ).toMatchObject({ items: [{ name: 'Monday' }] });
    const find = aiTools().find((t) => t.name === 'find_records');
    expect(await find?.run(ctx, { kind: 'visit' })).toEqual([
      { kind: 'visit', name: 'Monday', Seen: ['Rex'] },
    ]);
    expect(await ok('relations', { object: 'pet' })).toHaveLength(1);
    expect(await ok('relationLinks', { id: r?.id })).toBe(1);
    expect(await ok('deleteRelation', { id: r?.id, links: 1 })).toBe(true);
  });

  it('shows someone who sees only their own records no hidden links or places', async () => {
    const { ctx } = await owner();
    const user = createUser(ctx, {
      name: 'Own',
      email: 'own@mail.example',
      role: 'staff',
      password: 'correct horse battery',
    });
    setUserAccess(ctx, user.id, { sees: 'own', team: null });
    const mine = createContact(ctx, { firstName: 'Mine', ownerId: user.id });
    const hidden = createContact(ctx, { firstName: 'Hidden' });
    linkContacts(ctx, {
      contactId: mine.id,
      otherId: hidden.id,
      kindId: 'spouse',
      otherIsFrom: true,
    });
    for (const c of [mine, hidden]) setPlace(ctx, { type: 'contact', id: c.id, text: '1, 1' });
    const seen = await seenBy(ctx, getUser(ctx, user.id), (c) => ({
      links: contactLinks(c, mine.id),
      map: customerMap(c).spots.map((s) => s.name),
      asked: c.db.prepare('SELECT count(*) FROM address_lookups').pluck().get(),
    }));
    expect(seen).toEqual({ links: [], map: ['Mine'], asked: 0 });
  });

  it('puts people on the map; finding places waits for the owner, then runs by itself', async () => {
    const { ctx, ok, base } = await owner();
    const ann = createContact(ctx, { firstName: 'Ann', country: 'GB', postcode: 'SW1A 1AA' });
    await ok('setPlace', { type: 'contact', id: ann.id, text: '51.5, -0.1' });
    expect(await ok('place', { type: 'contact', id: ann.id })).toMatchObject({ lat: 51.5 });
    expect(await ok('place', { type: 'company', id: 'none' })).toBeNull();
    expect(await ok('customerMap', { near: '51.5, -0.1', withinKm: 1 })).toMatchObject({
      spots: [{ name: 'Ann' }],
    });
    await ok('setPlace', { type: 'contact', id: ann.id, text: null });

    const asked: string[] = [];
    const bg = createBackground(ctx, {
      model: null,
      deps: {
        fetch: ((url: URL) => {
          asked.push(url.href);
          return Promise.resolve(Response.json([{ lat: '51.501', lon: '-0.141' }]));
        }) as unknown as typeof fetch,
      },
    });
    await bg.runJob('places');
    expect(asked).toEqual([]);
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('setAddressLookup', { on: true })).toBe(403);
    // An address of digits, so not even its name is looked up in a test.
    await ok('setAddressLookup', { on: true, url: 'https://93.184.216.34/search' });
    await bg.runJob('places');
    expect(asked).toHaveLength(1);
    expect(await ok('place', { type: 'contact', id: ann.id })).toMatchObject({ source: 'lookup' });
    expect(await ok('addressLookup')).toMatchObject({ on: true });
  });

  it('runs, saves and exports a report on how a detail changed', async () => {
    const { ok, raw } = await owner();
    const fields = await ok<{ contacts: { field: string }[] }>('historyReportFields');
    expect(fields.contacts[0]?.field).toBe('lifecycleStage');
    const definition = {
      object: 'contacts',
      period: 'all_time',
      history: { field: 'lifecycleStage', show: 'month_ends' },
    };
    const report = await ok<Id>('saveReport', { name: 'Stages by month', definition });
    const csv = await (await raw('exportReport', { id: report.id, format: 'csv' })).text();
    expect(csv).toMatch(/\d{4}-\d\d · /);
    expect((await raw('exportReport', { id: report.id, format: 'pdf' })).status).toBe(200);
    const board = await ok<Id>('createDashboard', {
      dashboard: { name: 'Board', reportIds: [report.id] },
    });
    expect(await ok('dashboard', { id: board.id })).toMatchObject({
      reports: [{ title: 'Stages by month' }],
    });
  });

  it('keeps every new change behind a permission', () => {
    const viewer = { role: 'viewer', roleId: 'viewer', permissions: ['read'] } as never;
    for (const name of ['restoreRecords', 'linkContacts', 'setPlace', 'setRecordLink']) {
      const op = OPERATIONS[name];
      expect(op !== undefined && roleAllows(viewer, name, op)).toBe(false);
    }
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import {
  addLinkKind,
  addRelation,
  addressLookup,
  archiveRecord,
  contactLinks,
  createCompany,
  createContact,
  createDeal,
  createRecord,
  createSegment,
  createUser,
  customerMap,
  defineCustomField,
  defineObject,
  deleteLinkKind,
  deleteRecord,
  deleteRelation,
  ensureDefaultPipeline,
  eraseContact,
  exportContactData,
  getCompany,
  getContact,
  getDeal,
  getPlace,
  getSubscription,
  historyReportFields,
  importCompanies,
  importContacts,
  linkContacts,
  listLinkKinds,
  listRecords,
  listRelations,
  lookUpNextPlace,
  mergeCompanies,
  mergeContacts,
  moveDeal,
  previewRestore,
  queryContacts,
  recordHistory,
  relatedRecords,
  relationLinks,
  reportCsv,
  restoreRecords,
  runReport,
  saveReport,
  sendBlocker,
  setAddressLookup,
  setContactArchived,
  setLabels,
  setPlace,
  setRecordLink,
  subscribe,
  unlinkContacts,
  unsubscribe,
  updateCompany,
  updateContact,
  updateDeal,
  type Ctx,
} from '../src/index.js';
import { makeCtx, type TestCtx } from './helpers.js';

const DAY = 86_400_000;
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
});
const now = () => ctx.now().toISOString();
const person = (firstName: string, more: object = {}) =>
  createContact(ctx, { firstName, email: `${firstName.toLowerCase()}@example.com`, ...more });
const importing = (c: Ctx): Ctx => ({ ...c, importing: true });

describe('bringing records back to a past moment', () => {
  it('shows each field first, then restores only the chosen ones, and can be undone', () => {
    const ann = person('Ann', { phone: '+447700900001', lifecycleStage: 'customer' });
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    updateContact(ctx, ann.id, { firstName: 'Anna' });
    ctx.advance(1000);
    updateContact(ctx, ann.id, { firstName: 'WRONG', lifecycleStage: 'lead' });
    const wanted = { type: 'contact' as const, ids: [ann.id], at: then };

    const plan = previewRestore(ctx, wanted);
    expect(plan.items.map((i) => [i.label, i.now, i.back])).toEqual([
      ['First name', 'WRONG', 'Ann'],
      ['Stage', 'lead', 'customer'],
    ]);
    expect(getContact(ctx, ann.id).firstName).toBe('WRONG');

    ctx.advance(1000);
    const done = restoreRecords(ctx, { ...wanted, only: [`${ann.id}:firstName`], seen: plan.seen });
    expect(done.restored).toBe(1);
    expect(getContact(ctx, ann.id)).toMatchObject({ firstName: 'Ann', lifecycleStage: 'lead' });
    expect(recordHistory(ctx, { type: 'contact', id: ann.id }).items[0]).toMatchObject({
      from: 'WRONG',
      to: 'Ann',
    });

    if (done.undo === null) throw new Error('nothing to undo');
    ctx.advance(1000);
    restoreRecords(ctx, done.undo);
    expect(getContact(ctx, ann.id).firstName).toBe('WRONG');
  });

  it('finds everything a bad import changed and leaves what a person changed after it', () => {
    const [a, b, c] = [person('Ann'), person('Bob'), person('Cat')];
    const boss = createUser(ctx, {
      name: 'Boss',
      email: 'boss@example.com',
      password: 'a-long-pass-phrase-1',
      role: 'owner',
    });
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    for (const x of [a, b])
      updateContact(importing(ctx), x.id, { lastName: 'Oops', phone: '123456789' });
    updateContact(ctx, c.id, { lastName: 'Fine' });
    ctx.advance(1000);
    updateContact({ ...ctx, actor: { kind: 'user', id: boss.id, name: 'Boss' } }, a.id, {
      lastName: 'Fixed',
    });
    const wanted = { type: 'contact' as const, changedBy: 'import', at: then };
    const plan = previewRestore(ctx, wanted);
    expect(new Set(plan.items.map((i) => i.recordName))).toEqual(
      new Set(['Ann Fixed', 'Bob Oops']),
    );
    expect(plan.items.find((i) => i.key === `${a.id}:lastName`)).toMatchObject({
      suggested: false,
      changedBy: 'Boss',
    });
    expect(restoreRecords(ctx, wanted).restored).toBe(3);
    expect(getContact(ctx, a.id)).toMatchObject({ lastName: 'Fixed', phone: null });
    expect(getContact(ctx, b.id)).toMatchObject({ lastName: null, phone: null });
    expect(getContact(ctx, c.id).lastName).toBe('Fine');
    expect(() => restoreRecords(ctx, wanted)).toThrow(/nothing to bring back/);
  });

  it('brings records back from the archive, with labels, own fields and the deal’s stage', () => {
    ensureDefaultPipeline(ctx);
    defineCustomField(ctx, { objectType: 'contact', key: 'plan', label: 'Plan', type: 'text' });
    const ann = person('Ann', { custom: { plan: 'gold' } });
    setLabels(ctx, 'contact', ann.id, ['VIP']);
    const deal = createDeal(ctx, { name: 'Roof', amount: 100, contactId: ann.id });
    const lost = (
      ctx.db.prepare("SELECT id FROM pipeline_stages WHERE outcome = 'lost'").get() as {
        id: string;
      }
    ).id;
    const { closedAt } = moveDeal(ctx, deal.id, lost, 'Too dear');
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    updateContact(ctx, ann.id, { custom: { plan: null } });
    setLabels(ctx, 'contact', ann.id, []);
    setContactArchived(ctx, ann.id, true);
    moveDeal(ctx, deal.id, deal.stageId);
    updateDeal(ctx, deal.id, { amount: 5 });
    restoreRecords(ctx, { type: 'contact', ids: [ann.id], at: then });
    expect(getContact(ctx, ann.id)).toMatchObject({
      archivedAt: null,
      custom: { plan: 'gold' },
      labels: ['VIP'],
    });
    restoreRecords(ctx, { type: 'deal', ids: [deal.id], at: then });
    expect(getDeal(ctx, deal.id)).toMatchObject({
      stageId: lost,
      reason: 'Too dear',
      amountCents: 10_000,
      closedAt, // When it was really lost, not today.
    });
  });

  it('never touches opting out, even when an old address comes back', () => {
    const ann = person('Ann');
    subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'form' });
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    unsubscribe(ctx, ann.id, 'email', 'link');
    updateContact(ctx, ann.id, { email: 'new@example.com' });
    restoreRecords(ctx, { type: 'contact', ids: [ann.id], at: then });
    expect(getContact(ctx, ann.id).email).toBe('ann@example.com');
    expect(getSubscription(ctx, ann.id, 'email')?.status).toBe('unsubscribed');
    expect(sendBlocker(ctx, ann.id, 'email', 'marketing')).toMatch(/do-not-send/);
  });

  it('says plainly what can’t come back, without stopping the rest', () => {
    const ann = person('Ann', { phone: '+447700900001' });
    const other = person('Other');
    const dup = person('Dup');
    const merged = person('Merged');
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    const late = person('Late');
    updateContact(ctx, ann.id, { email: 'ann2@example.com', phone: null });
    ctx.db.prepare('DELETE FROM contact_emails').run();
    updateContact(ctx, other.id, { email: 'ann@example.com' });
    setPlace(ctx, { type: 'contact', id: ann.id, text: '1, 2' });
    mergeContacts(ctx, merged.id, dup.id);
    ctx.advance(1000);
    const r = restoreRecords(ctx, {
      type: 'contact',
      ids: [ann.id, late.id, dup.id, merged.id],
      at: then,
      only: [`${ann.id}:email`, `${ann.id}:phone`, `${ann.id}:place`],
    });
    expect(r.items.find((i) => i.label === 'Email')?.kept).toMatch(/already/i);
    expect(getContact(ctx, ann.id).phone).toBe('+447700900001');
    expect(r.skipped.map((s) => s.why)).toEqual([
      expect.stringMatching(/added after/),
      expect.stringMatching(/erased or merged/),
      expect.stringMatching(/merged into it/),
    ]);
    const place = previewRestore(ctx, { type: 'contact', ids: [ann.id], at: then }).items.find(
      (i) => i.label === 'Place on the map',
    );
    expect(place?.kept).toMatch(/own page/);
    expect(() => previewRestore(ctx, { type: 'contact', ids: [ann.id] })).toThrow(/moment/);
    expect(() => previewRestore(ctx, { type: 'contact', at: then })).toThrow(/records/);
  });

  it('leaves a value that changed after the preview was looked at', () => {
    const co = createCompany(ctx, { name: 'Acme' });
    ctx.advance(1000);
    const then = now();
    ctx.advance(1000);
    updateCompany(ctx, co.id, { name: 'Acme 2', industry: 'Food' });
    const wanted = { type: 'company' as const, ids: [co.id], at: then };
    const { seen } = previewRestore(ctx, wanted);
    ctx.advance(1000);
    updateCompany(ctx, co.id, { name: 'Acme 3' });
    restoreRecords(ctx, { ...wanted, seen });
    expect(getCompany(ctx, co.id)).toMatchObject({ name: 'Acme 3', industry: null });
  });
});

describe('links between people', () => {
  const link = (a: string, b: string, kindId: string, otherIsFrom = false) =>
    linkContacts(ctx, { contactId: a, otherId: b, kindId, otherIsFrom });

  it('reads right from each side, and is in both histories', () => {
    const [mum, kid, pal] = [person('Mum'), person('Kid'), person('Pal')];
    link(kid.id, mum.id, 'parent', true);
    link(kid.id, pal.id, 'referral', true);
    expect(contactLinks(ctx, kid.id).map((l) => [l.label, l.name])).toEqual([
      ['Parent', 'Mum'],
      ['Referred by', 'Pal'],
    ]);
    expect(contactLinks(ctx, mum.id)).toMatchObject([{ label: 'Child', name: 'Kid' }]);
    expect(contactLinks(ctx, pal.id)).toMatchObject([{ label: 'Referred', name: 'Kid' }]);
    expect(recordHistory(ctx, { type: 'contact', id: mum.id }).items[0]).toMatchObject({
      label: 'Child',
      from: null,
      to: 'Kid',
    });
    const [first] = contactLinks(ctx, mum.id);
    expect(unlinkContacts(ctx, mum.id, first?.id ?? '')).toEqual([]);
    expect(contactLinks(ctx, kid.id)).toHaveLength(1);
    expect(() => unlinkContacts(ctx, mum.id, 'nope')).toThrow(/not found/i);
  });

  it('refuses the same link twice, either way round, and a person linked to themselves', () => {
    const [a, b] = [person('Ann'), person('Bob')];
    link(a.id, b.id, 'spouse');
    expect(() => link(b.id, a.id, 'spouse')).toThrow(/already linked to Ann/);
    expect(() => link(a.id, a.id, 'spouse')).toThrow(/themselves/);
    expect(() => link(a.id, b.id, 'nope')).toThrow(/not found/i);
  });

  it('takes the business’s own kinds, and finds people by them in lists', () => {
    const [a, b, c] = [person('Ann'), person('Bob'), person('Cat')];
    const kind = addLinkKind(ctx, { fromLabel: 'Landlord', toLabel: 'Tenant' });
    link(a.id, b.id, kind.id, true);
    link(c.id, b.id, 'referral', true);
    const named = (value: string) =>
      queryContacts(ctx, { field: 'links', op: 'eq', value }).items.map((x) => x.firstName);
    expect(named('landlord')).toEqual(['Ann']);
    expect(named('Tenant')).toEqual(['Bob']);
    const list = createSegment(ctx, {
      name: 'Sent to us',
      filter: { field: 'links', op: 'eq', value: 'Referred by' },
    });
    expect(queryContacts(ctx, list.filter).items.map((x) => x.id)).toEqual([c.id]);
    expect(
      queryContacts(ctx, { field: 'links', op: 'is_empty' }).items.map((x) => x.firstName),
    ).toEqual([]);
    expect(() => addLinkKind(ctx, { fromLabel: 'tenant' })).toThrow(/already/);
    expect(() => {
      deleteLinkKind(ctx, kind.id);
    }).toThrow(/1 link still uses/);
    expect(() => {
      deleteLinkKind(ctx, 'spouse');
    }).toThrow(/comes with SAM/);
    expect(() => {
      deleteLinkKind(ctx, 'nope');
    }).toThrow(/not found/i);
    unlinkContacts(ctx, a.id, contactLinks(ctx, a.id)[0]?.id ?? '');
    deleteLinkKind(ctx, kind.id);
    expect(listLinkKinds(ctx).some((k) => k.id === kind.id)).toBe(false);
  });

  it('moves links on a merge without doubles, and is in the copy of someone’s data and gone on erasing', () => {
    const [keep, dup, x, y] = [person('Keep'), person('Dup'), person('Xan'), person('Yan')];
    link(keep.id, dup.id, 'works_with');
    link(keep.id, x.id, 'spouse');
    link(dup.id, x.id, 'spouse');
    link(y.id, dup.id, 'parent', true);
    setPlace(ctx, { type: 'contact', id: dup.id, text: '51.5, -0.1' });
    mergeContacts(ctx, keep.id, dup.id);
    expect(contactLinks(ctx, keep.id).map((l) => [l.label, l.name])).toEqual([
      ['Spouse', 'Xan'],
      ['Child', 'Yan'],
    ]);
    expect(getPlace(ctx, 'contact', keep.id)).toMatchObject({ lat: 51.5 });
    expect(exportContactData(ctx, keep.id)).toMatchObject({
      linkedPeople: [
        { label: 'Spouse', name: 'Xan' },
        { label: 'Child', name: 'Yan' },
      ],
      placeOnMap: { lat: 51.5, lng: -0.1 },
    });
    eraseContact(ctx, keep.id, 'keep@example.com');
    expect(contactLinks(ctx, x.id)).toEqual([]);
    expect(ctx.db.prepare('SELECT count(*) FROM map_places').pluck().get()).toBe(0);
    expect(recordHistory(ctx, { type: 'contact', id: x.id }).items[0]?.to).toBe('(removed)');
  });
});

describe('links between the business’s own records', () => {
  beforeEach(() => {
    defineObject(ctx, { key: 'pet', label: 'Pet' });
    defineObject(ctx, { key: 'visit', label: 'Visit' });
  });
  const relate = (many: boolean) => {
    addRelation(ctx, { object: 'visit', to: 'pet', label: 'Pet seen', otherLabel: 'Visits', many });
    const [r] = listRelations(ctx, 'visit');
    if (r === undefined) throw new Error('no relation');
    return r;
  };

  it('shows from both sides; one means the new takes the place of the old', () => {
    const ann = person('Ann');
    const r = relate(false);
    const rex = createRecord(ctx, 'pet', { name: 'Rex', contactId: ann.id });
    const tom = createRecord(ctx, 'pet', { name: 'Tom' });
    const v = createRecord(ctx, 'visit', { name: 'Monday' });
    const set = (otherId: string, linked = true) =>
      setRecordLink(ctx, { recordId: v.id, relationId: r.id, otherId, outward: true, linked });
    expect(set(rex.id)[0]?.records.map((x) => x.name)).toEqual(['Rex']);
    expect(relatedRecords(ctx, rex.id)).toMatchObject([
      { label: 'Visits', many: true, records: [{ name: 'Monday' }] },
    ]);
    // Automations hear of it from the record that belongs to someone.
    const event = ctx.db
      .prepare("SELECT properties FROM events WHERE type = 'custom.pet.updated'")
      .pluck()
      .get() as string;
    expect(JSON.parse(event)).toMatchObject({ linked: 'Visits', otherName: 'Monday' });
    expect(set(tom.id)[0]?.records.map((x) => x.name)).toEqual(['Tom']);
    expect(listRecords(ctx, 'visit', { linkedTo: tom.id }).items.map((x) => x.name)).toEqual([
      'Monday',
    ]);
    expect(listRecords(ctx, 'visit', { linkedTo: rex.id, relationId: r.id }).items).toEqual([]);
    expect(set(tom.id, false)[0]?.records).toEqual([]);
    expect(set(tom.id, false)[0]?.records).toEqual([]);
  });

  it('is safe when a record or the relation goes: only links go', () => {
    const r = relate(true);
    const rex = createRecord(ctx, 'pet', { name: 'Rex' });
    const tom = createRecord(ctx, 'pet', { name: 'Tom' });
    const v = createRecord(ctx, 'visit', { name: 'Monday' });
    for (const p of [rex, tom]) {
      setRecordLink(ctx, {
        recordId: p.id,
        relationId: r.id,
        otherId: v.id,
        outward: false,
        linked: true,
      });
    }
    archiveRecord(ctx, tom.id);
    expect(relatedRecords(ctx, v.id)[0]?.records).toMatchObject([
      { name: 'Rex', archived: false },
      { name: 'Tom', archived: true },
    ]);
    deleteRecord(ctx, rex.id);
    expect(relatedRecords(ctx, v.id)[0]?.records).toHaveLength(1);
    expect(relationLinks(ctx, r.id)).toBe(1);
    expect(() => {
      deleteRelation(ctx, r.id, 0);
    }).toThrow(/1 links now/);
    deleteRelation(ctx, r.id, 1);
    expect(() => {
      deleteRelation(ctx, r.id, 0);
    }).toThrow(/not found/i);
    expect(listRecords(ctx, 'visit').items).toHaveLength(1);
  });

  it('refuses links that make no sense', () => {
    const r = relate(true);
    const rex = createRecord(ctx, 'pet', { name: 'Rex' });
    const v = createRecord(ctx, 'visit', { name: 'Monday' });
    const base = { relationId: r.id, linked: true };
    expect(() => relate(true)).toThrow(/already has something called/);
    expect(() =>
      setRecordLink(ctx, { ...base, recordId: v.id, otherId: v.id, outward: true }),
    ).toThrow(/links to Pets/);
    expect(() =>
      setRecordLink(ctx, { ...base, recordId: v.id, otherId: rex.id, outward: false }),
    ).toThrow(/not found/i);
    addRelation(ctx, {
      object: 'pet',
      to: 'pet',
      label: 'Mother',
      otherLabel: 'Young',
      many: false,
    });
    const own = listRelations(ctx, 'pet').find((x) => x.label === 'Mother');
    expect(() =>
      setRecordLink(ctx, {
        relationId: own?.id ?? '',
        linked: true,
        recordId: rex.id,
        otherId: rex.id,
        outward: true,
      }),
    ).toThrow(/itself/);
    expect(() =>
      addRelation(ctx, { object: 'pet', to: 'pet', label: 'Kin', otherLabel: 'kin', many: true }),
    ).toThrow(/different names/);
  });
});

describe('customers on the map', () => {
  it('measures from someone, from typed coordinates, and says who has no place', () => {
    const [a, b, c] = [person('Ann'), person('Bob'), person('Cat')];
    const co = createCompany(ctx, { name: 'Paris Ltd' });
    setPlace(ctx, { type: 'contact', id: a.id, text: '51.5074, -0.1278' });
    setPlace(ctx, { type: 'contact', id: b.id, text: '51.5155° N, 0.0922° W' });
    setPlace(ctx, { type: 'company', id: co.id, text: '48.8566, 2.3522' });
    const near = customerMap(ctx, { near: { type: 'contact', id: a.id } });
    expect(near.spots.map((s) => [s.name, Math.round(s.km ?? 0)])).toEqual([
      ['Bob', 3],
      ['Paris Ltd', 344],
    ]);
    expect(near).toMatchObject({ unplaced: 1, from: { name: 'Ann' } });
    expect(customerMap(ctx, { near: '48.8, 2.3', withinKm: 20 }).spots.map((s) => s.name)).toEqual([
      'Paris Ltd',
    ]);
    expect(customerMap(ctx, { type: 'contact' }).spots.map((s) => s.km)).toEqual([null, null]);
    expect(() => customerMap(ctx, { near: { type: 'contact', id: c.id } })).toThrow(
      /no place on the map/,
    );
    expect(() => customerMap(ctx, { near: 'London' })).toThrow(/latitude and longitude/);
    expect(() => setPlace(ctx, { type: 'contact', id: c.id, text: 'London' })).toThrow(
      /latitude and longitude/,
    );
    expect(setPlace(ctx, { type: 'contact', id: a.id, text: '' })).toBeNull();
    expect(recordHistory(ctx, { type: 'contact', id: a.id }).items[0]).toMatchObject({
      label: 'Place on the map',
      from: '51.5074, -0.1278',
      to: null,
    });
  });

  it('imports latitude and longitude columns for people and companies', () => {
    const r = importContacts(
      ctx,
      'Name,Email,Lat,Long\nAnn,ann@example.com,51.5,-0.1\nBob,bob@example.com,95,1\nCat,cat@example.com,5,\n',
    );
    expect(r).toMatchObject({ created: 1, failed: 2 });
    importContacts(ctx, 'Email,Latitude,Longitude\nann@example.com,52,1\n');
    expect(customerMap(ctx).spots).toMatchObject([{ name: 'Ann', lat: 52, lng: 1 }]);
    const co = 'Name,Latitude,Longitude\nAcme,10,20\n';
    importCompanies(ctx, co);
    importCompanies(ctx, co.replace('10', '11'));
    expect(customerMap(ctx, { type: 'company' }).spots).toMatchObject([{ name: 'Acme', lat: 11 }]);
    const [dup] = [createCompany(ctx, { name: 'Acme B' })];
    mergeCompanies(ctx, dup.id, customerMap(ctx, { type: 'company' }).spots[0]?.id ?? '');
    expect(getPlace(ctx, 'company', dup.id)).toMatchObject({ lat: 11, source: 'import' });
  });

  const fake = (answer: (q: string) => Response) => {
    const asked: { url: URL; headers: Record<string, string> }[] = [];
    return {
      asked,
      deps: {
        lookup: () => Promise.resolve(['93.184.216.34']),
        fetch: ((url: URL, init: { headers: Record<string, string> }) => {
          asked.push({ url, headers: init.headers });
          return Promise.resolve(answer(url.searchParams.get('q') ?? ''));
        }) as unknown as typeof fetch,
      },
    };
  };
  const found = (lat: string, lon: string) => Response.json([{ lat, lon, display_name: 'x' }]);

  it('asks nobody until it is on; then only the address, each one once', async () => {
    const a = person('Ann', { country: 'GB', postcode: 'SW1A 1AA' });
    const b = person('Bob', { country: 'GB', postcode: 'SW1A 1AA' });
    person('Cat', { country: 'GB' });
    const f = fake((q) => (q.startsWith('SW1A') ? found('51.501', '-0.141') : Response.json([])));
    expect(await lookUpNextPlace(ctx, f.deps)).toBe(false);
    expect(f.asked).toEqual([]);

    expect(setAddressLookup(ctx, { on: true })).toMatchObject({ on: true, waiting: 1 });
    expect(await lookUpNextPlace(ctx, f.deps)).toBe(true);
    expect(await lookUpNextPlace(ctx, f.deps)).toBe(false);
    expect(f.asked).toHaveLength(1);
    expect(Object.fromEntries(f.asked[0]?.url.searchParams ?? [])).toEqual({
      q: 'SW1A 1AA, GB',
      format: 'jsonv2',
      limit: '1',
    });
    expect(JSON.stringify(f.asked[0])).not.toMatch(/ann|bob|example\.com/i);
    expect(getPlace(ctx, 'contact', b.id)).toMatchObject({ lat: 51.501, source: 'lookup' });

    // They move: the new address is asked, and with no answer the old spot goes.
    updateContact(ctx, a.id, { postcode: 'ZZ9 9ZZ' });
    expect(await lookUpNextPlace(ctx, f.deps)).toBe(true);
    expect(getPlace(ctx, 'contact', a.id)).toBeNull();
    expect(addressLookup(ctx)).toMatchObject({ waiting: 0, notFound: 1, askedToday: 2 });
    // Typed in by hand always wins over an address.
    setPlace(ctx, { type: 'contact', id: a.id, text: '1, 1' });
    updateContact(ctx, a.id, { postcode: 'SW1A 1AA' });
    await lookUpNextPlace(ctx, f.deps);
    expect(getPlace(ctx, 'contact', a.id)).toMatchObject({ lat: 1, source: 'typed' });
  });

  it('stops at the daily limit, and turns itself off when the service says so', async () => {
    person('Ann', { country: 'GB', postcode: 'A1' });
    setAddressLookup(ctx, { on: true, url: 'https://maps.example.com/search' });
    const put = ctx.db.prepare('INSERT INTO address_lookups VALUES (?, NULL, NULL, ?)');
    for (let i = 0; i < 200; i++) put.run(`x${String(i)}`, now());
    const refuse = fake(() => new Response('', { status: 429 }));
    expect(await lookUpNextPlace(ctx, refuse.deps)).toBe(false);
    ctx.advance(2 * DAY);
    for (const [answer, error] of [
      [() => new Response('', { status: 500 }), /answered 500/],
      [() => new Response('<html>'), /unexpected/],
      [
        () => {
          throw new Error('offline');
        },
        /Could not reach/,
      ],
    ] as const) {
      await expect(lookUpNextPlace(ctx, fake(answer).deps)).rejects.toThrow(error);
    }
    await expect(lookUpNextPlace(ctx, refuse.deps)).rejects.toThrow(/asked SAM to stop/);
    expect(refuse.asked[0]?.url.hostname).toBe('maps.example.com');
    expect(addressLookup(ctx).on).toBe(false);
    expect(() => setAddressLookup(ctx, { on: true, url: 'http://x.example.com' })).toThrow(/https/);
  });
});

describe('reports on how a detail changed', () => {
  it('counts each value at the end of each month', () => {
    const a = person('Ann');
    person('Bob');
    ctx.advance(40 * DAY); // January
    updateContact(ctx, a.id, { lifecycleStage: 'customer' });
    ctx.advance(30 * DAY); // February
    const gone = person('Gone');
    setContactArchived(ctx, gone.id, true);
    const definition = {
      object: 'contacts' as const,
      period: 'all_time' as const,
      history: { field: 'lifecycleStage', show: 'month_ends' as const },
    };
    const r = runReport(ctx, definition);
    expect(r.rows.map((x) => `${x.key}: ${x.text}`)).toEqual([
      '2026-12 · subscriber: 2',
      '2026-12 · customer: 0',
      '2027-01 · subscriber: 1',
      '2027-01 · customer: 1',
      '2027-02 · subscriber: 1',
      '2027-02 · customer: 1',
    ]);
    expect(r).toMatchObject({ total: 2, chart: 'table' });
    const one = runReport(ctx, {
      ...definition,
      history: { ...definition.history, value: 'Customer' },
    });
    expect(one.rows.map((x) => x.value)).toEqual([0, 1, 1]);
    // Saved, emailed and exported like any other.
    const saved = saveReport(ctx, { name: 'Stages', definition });
    expect(reportCsv(runReport(ctx, saved.definition, saved.name)).bytes.toString()).toContain(
      '2027-01 · customer',
    );
  });

  it('works out how long records stay in each value, open deal stages only', () => {
    ensureDefaultPipeline(ctx);
    const stages = ctx.db
      .prepare('SELECT id, name, outcome FROM pipeline_stages ORDER BY position')
      .all() as { id: string; name: string; outcome: string }[];
    const d = createDeal(ctx, { name: 'Roof', amount: 1 });
    ctx.advance(4 * DAY);
    moveDeal(ctx, d.id, stages[1]?.id ?? '');
    ctx.advance(DAY);
    moveDeal(ctx, d.id, stages.find((s) => s.outcome === 'won')?.id ?? '');
    ctx.advance(9 * DAY);
    const r = runReport(ctx, {
      object: 'deals',
      period: 'all_time',
      history: { field: 'stageId', show: 'time_in' },
    });
    expect(r.rows.map((x) => [x.key, x.text])).toEqual([
      [stages[0]?.name, '4 days'],
      [stages[1]?.name, '1 day'],
    ]);
    expect(r.unit).toBe('days');
  });

  it('says who changed it, own fields included, and refuses what makes no sense', () => {
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'plan',
      label: 'Plan',
      type: 'select',
      options: Array.from({ length: 12 }, (_, i) => `P${String(i)}`),
    });
    const people = Array.from({ length: 12 }, (_, i) => person(`Q${String(i)}`));
    people.forEach((p, i) =>
      updateContact(i < 4 ? importing(ctx) : ctx, p.id, { custom: { plan: `P${String(i)}` } }),
    );
    const of = (show: 'who' | 'month_ends' | 'time_in', more: object = {}) =>
      runReport(ctx, {
        object: 'contacts',
        period: 'all_time',
        history: { field: 'custom.plan', show },
        ...more,
      });
    expect(of('who').rows.map((r) => [r.key, r.value])).toEqual([
      ['SAM', 8],
      ['Import', 4],
    ]);
    const many = of('month_ends');
    expect(many.rows).toHaveLength(10);
    expect(many.rows.at(-1)).toMatchObject({ key: '2026-12 · Everything else', value: 3 });
    expect(historyReportFields(ctx).contacts.at(-1)).toEqual({
      field: 'custom.plan',
      label: 'Plan',
    });
    expect(() => of('who', { compare: true })).toThrow(/does not take compare/);
    expect(() => of('who', { object: 'tickets' })).toThrow(/contacts and deals/);
    expect(() => of('who', { history: { field: 'email', show: 'who' } })).toThrow(/can’t follow/);
  });
});

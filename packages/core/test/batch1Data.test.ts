import { describe, expect, it } from 'vitest';
import {
  addNote,
  createWorkflow,
  aiStopped,
  applyChanges,
  askAssistant,
  assignOwner,
  builtInActions,
  changeLabels,
  createCompany,
  createContact,
  createDeal,
  createSegment,
  createTask,
  createTicket,
  createUser,
  customFieldUses,
  dataQuality,
  dataQualityRecords,
  decideChange,
  defineCustomField,
  deleteCustomField,
  ensureDefaultPipeline,
  getCompany,
  getContact,
  getDeal,
  getTicket,
  listAudit,
  listCompanies,
  listContacts,
  listCustomFields,
  listDeals,
  listLabels,
  listTasks,
  mergeCompanies,
  mergeContacts,
  mergeMany,
  moveDeal,
  previewAiUndo,
  queueChange,
  recordHistory,
  saveEntryRules,
  saveStageRules,
  segmentMembers,
  setAiStopped,
  setContactArchived,
  setDealArchived,
  stoppable,
  undoAiChanges,
  updateCompany,
  updateContact,
  updateCustomField,
  updateDeal,
  type ChatModel,
  type Ctx,
} from '../src/index.js';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { correctedEmail } from '../src/crm/dataQuality.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;
const model: ChatModel = {
  name: 'fake',
  chat: () => Promise.resolve({ content: 'Hello', toolCalls: [] }),
};
const wide = { from: '2026-01-01T00:00:00Z', to: '2027-12-31T00:00:00Z' };

function setup() {
  const ctx = makeCtx();
  const sam = createUser(ctx, {
    name: 'Sam',
    email: 'sam@bloom.example',
    role: 'owner',
    password: 'orchid-lamp-42',
  });
  const as: Ctx = { ...ctx, actor: { kind: 'user', id: sam.id, name: 'Sam' } };
  const ai: Ctx = { ...as, ai: 'AI (approved by Sam)' };
  return { ctx, sam, as, ai };
}

describe('migration 58', () => {
  it('marks what the AI made before, and goes back to the exact earlier tables', () => {
    const db = openDatabase(':memory:');
    const before = migrations.filter((m) => m.version < 58);
    migrateUp(db, before);
    const schema = () =>
      db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
    const old = schema();
    const at = '2026-01-01T00:00:00.000Z';
    const contact = db.prepare(
      `INSERT INTO contacts (id, email, lifecycle_stage, source, custom, created_at, updated_at)
       VALUES (?, ?, 'lead', ?, '{}', ?, ?)`,
    );
    contact.run('c1', 'a@x.example', 'assistant', at, at);
    contact.run('c2', 'b@x.example', 'form', at, at);
    db.prepare(
      `INSERT INTO tasks (id, title, status, priority, created_at, updated_at)
       VALUES ('t1', 'Call', 'open', 'normal', ?, ?), ('t2', 'Mine', 'open', 'normal', ?, ?)`,
    ).run(at, at, at, at);
    // As a SAM of that time wrote it.
    db.prepare(
      `INSERT INTO audit_log (id, at, actor_kind, action, summary, details)
       VALUES ('a1', ?, 'system', 'ai_change.applied', 'x', ?)`,
    ).run(at, JSON.stringify({ tool: 'create_task', result: 't1' }));
    migrateUp(
      db,
      migrations.filter((m) => m.version <= 58),
    );
    expect(db.prepare('SELECT id, made_by_ai FROM contacts ORDER BY id').raw().all()).toEqual([
      ['c1', 'AI'],
      ['c2', null],
    ]);
    expect(db.prepare('SELECT id, made_by_ai FROM tasks ORDER BY id').raw().all()).toEqual([
      ['t1', 'AI'],
      ['t2', null],
    ]);
    migrateDown(db, migrations, 57);
    expect(schema()).toEqual(old);
  });
});

describe('records made by AI', () => {
  it('are marked when a person approves them, and not when a person makes them', () => {
    const { as, sam } = setup();
    const [made] = applyChanges(as, [
      { tool: 'create_contact', args: { firstName: 'Ann', email: 'ann@mail.example' } },
      { tool: 'create_deal', args: { name: 'Wreath', contact: 'Ann' } },
      { tool: 'create_task', args: { title: 'Call Ann', contact: 'Ann' } },
      { tool: 'create_ticket', args: { subject: 'Late', contact: 'Ann' } },
    ]);
    const by = 'AI (approved by Sam)';
    expect(getContact(as, String(made?.id)).madeByAi).toBe(by);
    expect(listDeals(as).items[0]?.madeByAi).toBe(by);
    expect(listTasks(as).items[0]?.madeByAi).toBe(by);
    expect(createTicket(as, { subject: 'Mine' }).madeByAi).toBeNull();
    expect(createTask(as, { title: 'Mine' }).madeByAi).toBeNull();
    expect(createCompany(as, { name: 'Mine' }).madeByAi).toBeNull();

    const waiting = queueChange(as, builtInActions(), {
      tool: 'create_contact',
      args: { firstName: 'Bo', email: 'bo@mail.example' },
      requestedBy: 'Claude Desktop',
      user: sam,
    });
    const done = decideChange(as, builtInActions(), waiting.id, { approve: true, by: sam });
    expect(getContact(as, JSON.parse(done.result ?? '') as string).madeByAi).toBe(
      'Claude Desktop (approved by Sam)',
    );
  });
});

describe('undoing AI changes', () => {
  it('puts back one change, and says when it can’t', () => {
    const { as, ai } = setup();
    const ann = createContact(as, { firstName: 'Ann', email: 'ann@mail.example' });
    updateContact(ai, ann.id, { firstName: 'Anne', phone: '+14155550100' });
    const rows = recordHistory(as, { type: 'contact', id: ann.id }).items;
    expect(rows.map((r) => r.changedByName)).toEqual([
      'AI (approved by Sam)',
      'AI (approved by Sam)',
    ]);
    const change = rows.find((r) => r.field === 'firstName')?.id ?? '';
    expect(previewAiUndo(as, { changeId: change }).items).toMatchObject([
      { recordName: 'Anne', label: 'First name', now: 'Anne', back: 'Ann', kept: null },
    ]);
    expect(getContact(as, ann.id).firstName).toBe('Anne');
    undoAiChanges(as, { changeId: change });
    expect(getContact(as, ann.id)).toMatchObject({ firstName: 'Ann', phone: '+14155550100' });
    // Undoing is in the history and the activity log, as the person's own change.
    expect(recordHistory(as, { type: 'contact', id: ann.id }).items[0]).toMatchObject({
      field: 'firstName',
      to: 'Ann',
      changedByName: 'Sam',
    });
    expect(listAudit(as, {}).items.map((a) => a.summary)).toContain('Undid 1 AI change');
    expect(() => undoAiChanges(as, { changeId: change })).toThrow('Sam changed it afterwards');
    expect(() => undoAiChanges(as, { changeId: 'nope' })).toThrow('was not found');
  });

  it('undoes a period but keeps what people changed afterwards', () => {
    const { ctx, as, ai } = setup();
    const sales = ensureDefaultPipeline(as);
    const stage = (o: string) => sales.stages.find((s) => s.outcome === o)?.id ?? '';
    for (const [objectType, key, label, formula] of [
      ['contact', 'plan', 'Plan', null],
      ['contact', 'gone', 'Gone', null],
      ['deal', 'seats', 'Seats', null],
      ['deal', 'total', 'Total', '{seats} * 2'],
    ] as const) {
      defineCustomField(as, {
        objectType,
        key,
        label,
        type: objectType === 'deal' ? 'number' : 'text',
        ...(formula === null ? {} : { formula }),
      });
    }
    const ann = createContact(as, { firstName: 'Ann', email: 'ann@mail.example' });
    const bo = createContact(as, { firstName: 'Bo', email: 'bo@mail.example' });
    const co = createCompany(as, { name: 'Bloom' });
    const deal = createDeal(as, { name: 'Wreath', amount: 10, custom: { seats: 1 } });
    changeLabels(as, { type: 'contact', ids: [ann.id], add: ['Old'] });
    ctx.advance(DAY);

    updateContact(ai, ann.id, {
      firstName: 'A1',
      lastName: 'L1',
      custom: { plan: 'x', gone: 'y' },
    });
    updateContact(ai, ann.id, { firstName: 'A2' });
    changeLabels(ai, { type: 'contact', ids: [ann.id], add: ['VIP'] });
    updateContact(as, ann.id, { lastName: 'Smith' });
    setContactArchived(ai, bo.id, true);
    updateContact(ai, bo.id, { phone: '+14155550100' });
    updateContact({ ...ctx, importing: true }, bo.id, { phone: '+14155550101' });
    updateCompany(ai, co.id, { industry: 'Flowers' });
    updateCompany({ ...ctx, origin: { workflowId: 'w', enrollmentId: 'e' } }, co.id, {
      industry: 'Plants',
    });
    updateCompany(ai, co.id, { country: 'GB' });
    updateDeal(ai, deal.id, { amount: 99, custom: { seats: 5 } });
    moveDeal(ai, deal.id, stage('lost'), 'Too dear');
    const temp = createContact(ai, { firstName: 'Tim', email: 'tim@mail.example' });
    updateContact(ai, temp.id, { firstName: 'Timothy' });
    ctx.db.prepare('DELETE FROM contacts WHERE id = ?').run(temp.id);
    const made = createCompany(ai, { name: 'Made by AI' });
    ctx.db.prepare("DELETE FROM custom_field_defs WHERE key = 'gone'").run();

    const plan = previewAiUndo(as, wide);
    const kept = Object.fromEntries(plan.items.map((i) => [`${i.recordName}: ${i.label}`, i.kept]));
    expect(kept).toEqual({
      'A2 Smith: First name': null,
      'A2 Smith: Last name': 'Sam changed it afterwards',
      'A2 Smith: Plan': null,
      'A2 Smith: gone': 'The field is no longer here',
      'A2 Smith: Labels': null,
      'Bo: Archived': null,
      'Bo: Phone': 'An import changed it afterwards',
      'Bloom: Industry': 'An automation changed it afterwards',
      'Bloom: Country': null,
      'Wreath: Amount': null,
      'Wreath: Seats': null,
      'Wreath: Stage': null,
      'A record that is no longer here: First name': 'The record is no longer here',
    });
    expect(plan.made).toEqual([
      { type: 'company', id: made.id, name: 'Made by AI', madeBy: 'AI (approved by Sam)' },
    ]);
    const done = undoAiChanges(as, wide);
    expect(done.items.filter((i) => i.kept === null)).toHaveLength(8);
    expect(getContact(as, ann.id)).toMatchObject({
      firstName: 'Ann',
      lastName: 'Smith',
      labels: ['Old'],
    });
    expect(getContact(as, ann.id).custom.plan).toBeUndefined();
    expect(getContact(as, bo.id)).toMatchObject({ archivedAt: null, phone: '+14155550101' });
    expect(getCompany(as, co.id)).toMatchObject({ industry: 'Plants', country: null });
    expect(getDeal(as, deal.id)).toMatchObject({
      amountCents: 1000,
      stageId: deal.stageId,
      reason: null,
      closedAt: null,
      custom: { seats: 1, total: 2 },
    });
    // Asking again changes nothing more.
    expect(undoAiChanges(as, wide).items.every((i) => i.kept !== null)).toBe(true);
  });

  it('explains every other reason a value stays', () => {
    const { ctx, as, ai } = setup();
    const ann = createContact(as, { firstName: 'Ann', email: 'ann@mail.example' });
    updateContact(ai, ann.id, { firstName: 'A1' });
    ctx.advance(DAY);
    const between = ctx.now().toISOString();
    ctx.advance(DAY);
    updateContact(ai, ann.id, { firstName: 'A2', lastName: 'X' });
    updateContact(ctx, ann.id, { lastName: 'Y' });
    updateContact(ai, ann.id, { source: 'fair' });
    ctx.db.prepare('UPDATE contacts SET source = NULL WHERE id = ?').run(ann.id);
    expect(previewAiUndo(as, { from: wide.from, to: between }).items[0]?.kept).toBe(
      'The AI changed it again later',
    );
    const reasons = () =>
      Object.fromEntries(previewAiUndo(as, wide).items.map((i) => [i.label, i.kept]));
    expect(reasons()).toEqual({
      'First name': null,
      'Last name': 'It was changed again afterwards',
      Source: 'It is already back',
    });
    ctx.db.prepare("UPDATE contacts SET source = 'shop' WHERE id = ?").run(ann.id);
    expect(reasons().Source).toBe('It was changed again afterwards');

    // A value that is no longer allowed is left, and the rest still goes back.
    const bo = createContact(as, { email: 'bo@mail.example', firstName: 'Bo' });
    updateContact(ai, bo.id, { email: 'bo2@mail.example', firstName: 'Bob' });
    createContact(as, { email: 'bo@mail.example' });
    const done = undoAiChanges(as, wide).items.filter((i) => i.recordId === bo.id);
    expect(done.find((i) => i.label === 'First name')?.kept).toBeNull();
    expect(done.find((i) => i.label === 'Email')?.kept).toContain('already');

    const deal = createDeal(as, { name: 'D' });
    ctx.db
      .prepare(
        `INSERT INTO record_changes (id, record_type, record_id, field, old_value, new_value, changed_by, changed_at)
         VALUES ('zz', 'deal', ?, 'reason', 'null', '"Price"', 'ai', ?)`,
      )
      .run(deal.id, ctx.now().toISOString());
    expect(previewAiUndo(as, { changeId: 'zz' }).items[0]).toMatchObject({
      kept: 'Change the reason on the deal itself',
      changedBy: 'AI',
    });
    setDealArchived(ai, deal.id, true);
    undoAiChanges(as, wide);
    expect(getDeal(as, deal.id).archivedAt).toBeNull();
    expect(() => previewAiUndo(as, { from: wide.to, to: wide.from })).toThrow('start must be');
  });
});

describe('the stop button for all AI', () => {
  it('refuses everything an AI does until it is turned back on', async () => {
    const { as, sam } = setup();
    const change = { tool: 'create_task', args: { title: 'Call' } };
    const waiting = queueChange(as, builtInActions(), { ...change, requestedBy: 'X', user: sam });
    const other = queueChange(as, builtInActions(), { ...change, requestedBy: 'X', user: sam });
    expect(setAiStopped(as, false)).toBeNull();
    expect(setAiStopped(as, true)).toMatchObject({ by: 'Sam' });
    expect(setAiStopped(as, true)).toEqual(aiStopped(as));
    const off = 'All AI is switched off';
    await expect(askAssistant(as, model, 'hi')).rejects.toThrow(off);
    await expect(stoppable(as, model).chat([])).rejects.toThrow(off);
    expect(() => applyChanges(as, [change])).toThrow(off);
    expect(() => queueChange(as, builtInActions(), { ...change, requestedBy: 'X' })).toThrow(off);
    expect(() =>
      decideChange(as, builtInActions(), waiting.id, { approve: true, by: sam }),
    ).toThrow(off);
    // Saying no is still possible.
    expect(decideChange(as, builtInActions(), other.id, { approve: false, by: sam }).status).toBe(
      'declined',
    );
    expect(setAiStopped(as, false)).toBeNull();
    expect((await askAssistant(as, stoppable(as, model), 'hi')).reply).toBe('Hello');
    expect(decideChange(as, builtInActions(), waiting.id, { approve: true, by: sam }).status).toBe(
      'applied',
    );
    expect(listAudit(as, {}).items.map((a) => a.action)).toEqual(
      expect.arrayContaining(['ai.stopped', 'ai.started']),
    );
  });
});

describe('labels', () => {
  it('go on and come off many records, filter lists and stay through a merge', () => {
    const { as } = setup();
    const ann = createContact(as, { firstName: 'Ann', email: 'ann@mail.example' });
    const bo = createContact(as, { firstName: 'Bo', email: 'bo@mail.example' });
    expect(changeLabels(as, { type: 'contact', ids: [ann.id, bo.id, 'x'], add: ['VIP'] })).toEqual({
      changed: 2,
      skipped: [{ id: 'x', reason: 'It is no longer here' }],
    });
    // Another spelling is the same label.
    expect(changeLabels(as, { type: 'contact', ids: [bo.id], add: ['vip', 'Press'] }).changed).toBe(
      1,
    );
    expect(getContact(as, bo.id).labels).toEqual(['VIP', 'Press']);
    expect(changeLabels(as, { type: 'contact', ids: [bo.id], add: ['press'] }).changed).toBe(0);
    expect(listLabels(as, 'contact')).toEqual([
      { label: 'Press', records: 1 },
      { label: 'VIP', records: 2 },
    ]);
    expect(listContacts(as, { label: 'Press' }).items.map((c) => c.id)).toEqual([bo.id]);
    expect(recordHistory(as, { type: 'contact', id: bo.id }).items[0]).toMatchObject({
      label: 'Labels',
      from: 'VIP',
      to: 'VIP, Press',
    });
    const people = (filter: unknown) => {
      const s = createSegment(as, { name: JSON.stringify(filter).slice(0, 90), filter });
      return segmentMembers(as, s.id).items.map((c) => c.firstName);
    };
    createContact(as, { firstName: 'Cy', email: 'cy@mail.example' });
    expect(people({ field: 'labels', op: 'eq', value: 'press' })).toEqual(['Bo']);
    expect(people({ field: 'labels', op: 'neq', value: 'Press' })).toEqual(['Ann', 'Cy']);
    expect(people({ field: 'labels', op: 'is_empty' })).toEqual(['Cy']);
    expect(people({ field: 'labels', op: 'is_not_empty' })).toEqual(['Ann', 'Bo']);
    expect(() => people({ field: 'labels', op: 'eq' })).toThrow('needs a label');

    changeLabels(as, { type: 'contact', ids: [ann.id], add: ['Local'], remove: ['vip'] });
    expect(mergeContacts(as, ann.id, bo.id).labels).toEqual(['Local', 'VIP', 'Press']);

    const a = createCompany(as, { name: 'A' });
    const b = createCompany(as, { name: 'B' });
    changeLabels(as, { type: 'company', ids: [b.id], add: ['Key'] });
    expect(listCompanies(as, { label: 'Key' }).items.map((c) => c.name)).toEqual(['B']);
    expect(mergeCompanies(as, a.id, b.id).labels).toEqual(['Key']);
    const deal = createDeal(as, { name: 'D' });
    changeLabels(as, { type: 'deal', ids: [deal.id], add: ['Hot'] });
    expect(listDeals(as, { label: 'Hot' }).items).toHaveLength(1);
    expect(listDeals(as, { label: 'Cold' }).items).toHaveLength(0);
  });

  it('are at most 20 on a record', () => {
    const { as } = setup();
    const co = createCompany(as, { name: 'A' });
    const twenty = Array.from({ length: 20 }, (_, i) => `L${String(i)}`);
    changeLabels(as, { type: 'company', ids: [co.id], add: twenty });
    expect(changeLabels(as, { type: 'company', ids: [co.id], add: ['one more'] }).skipped).toEqual([
      { id: co.id, reason: 'It would have more than 20 labels' },
    ]);
    expect(() => changeLabels(as, { type: 'company', ids: [co.id] })).toThrow('at least one label');
  });
});

describe('merging many duplicates', () => {
  it('keeps the chosen ones, and one failure loses nothing else', () => {
    const { ctx, as } = setup();
    const c = (n: string) => createContact(as, { firstName: n, email: `${n}@mail.example` }).id;
    const [a, b, d, e] = [c('a'), c('b'), c('d'), c('e')];
    const result = mergeMany(as, {
      type: 'contact',
      groups: [
        { keepId: b, mergeIds: [a, 'gone'] },
        { keepId: e, mergeIds: [d] },
      ],
    });
    expect(result.merged).toBe(2);
    expect(result.failed).toMatchObject([{ keepId: b, mergeId: 'gone' }]);
    expect(listContacts(as).items.map((x) => x.id)).toEqual([b, e]);

    const x = createCompany(as, { name: 'X' });
    const y = createCompany(as, { name: 'Y' });
    ctx.db.exec(
      "CREATE TEMP TRIGGER broken BEFORE UPDATE ON companies BEGIN SELECT RAISE(ABORT, 'disk'); END",
    );
    expect(
      mergeMany(as, { type: 'company', groups: [{ keepId: x.id, mergeIds: [y.id] }] }).failed[0]
        ?.reason,
    ).toBe('Something went wrong, so these two were left as is');
    ctx.db.exec('DROP TRIGGER broken');
    expect(getCompany(as, y.id).archivedAt).toBeNull();
  });
});

describe('where a field is used', () => {
  it('lists every place, and refuses to delete it until it is free', () => {
    const { as } = setup();
    const field = (objectType: 'contact' | 'company' | 'deal', key: string, extra = {}) =>
      defineCustomField(as, { objectType, key, label: key.toUpperCase(), type: 'text', ...extra });
    const plan = field('contact', 'plan', { type: 'select', options: ['Basic', 'Pro'] });
    const other = field('contact', 'plan_b');
    const size = field('company', 'size');
    const seats = field('deal', 'seats', { type: 'number' });
    field('deal', 'total', { type: 'number', formula: '{seats} * 2' });
    createSegment(as, {
      name: 'Pros',
      filter: { field: 'custom.plan', op: 'eq', value: 'Pro' },
    });
    saveEntryRules(as, { contact: { customer: ['custom.plan'] }, company: ['custom.size'] });
    const lost = ensureDefaultPipeline(as).stages.at(-1);
    saveStageRules(as, { [lost?.id ?? '']: ['custom.seats'] });
    const ann = createContact(as, { email: 'ann@mail.example', custom: { plan: 'Pro' } });

    createWorkflow(as, builtInActions(), {
      name: 'Welcome',
      definition: {
        trigger: { type: 'manual' },
        entry: 'n',
        nodes: [
          {
            id: 'n',
            type: 'action',
            action: 'add_note',
            params: { text: 'On {{custom.plan}}' },
            next: null,
          },
        ],
      },
    });

    expect(customFieldUses(as, plan.id)).toEqual({
      uses: [
        { kind: 'List', name: 'Pros' },
        { kind: 'Required details', name: 'Contacts at a certain stage' },
        { kind: 'Automation', name: 'Welcome' },
      ],
      records: 1,
    });
    expect(customFieldUses(as, other.id)).toEqual({ uses: [], records: 0 });
    expect(customFieldUses(as, size.id).uses).toEqual([
      { kind: 'Required details', name: 'Every company' },
    ]);
    expect(customFieldUses(as, seats.id).uses).toEqual([
      { kind: 'Required details', name: `Deals moving to ${lost?.name ?? ''}` },
      { kind: 'Calculated field', name: 'TOTAL' },
    ]);
    expect(() => deleteCustomField(as, plan.id)).toThrow('still used in list “Pros”');

    updateContact(as, ann.id, { custom: { plan_b: 'yes' } });
    expect(deleteCustomField(as, other.id)).toEqual({ records: 1 });
    expect(getContact(as, ann.id).custom).toEqual({ plan: 'Pro' });
    expect(() => customFieldUses(as, other.id)).toThrow('was not found');
  });

  it('changes a field without breaking what is chosen already', () => {
    const { as } = setup();
    const plan = defineCustomField(as, {
      objectType: 'contact',
      key: 'plan',
      label: 'Plan',
      type: 'select',
      options: ['Basic', 'Pro'],
    });
    const n = defineCustomField(as, {
      objectType: 'deal',
      key: 'n',
      label: 'N',
      type: 'number',
      formula: '{amount} * 2',
    });
    createContact(as, { email: 'ann@mail.example', custom: { plan: 'Pro' } });
    expect(() => updateCustomField(as, plan.id, { options: ['Basic'] })).toThrow(
      '“Pro” is still chosen on 1 record',
    );
    expect(() => updateCustomField(as, plan.id, { options: ['Pro', 'Pro'] })).toThrow('only once');
    expect(() => updateCustomField(as, n.id, { options: ['x'] })).toThrow('with choices');
    expect(() => updateCustomField(as, n.id, { required: true })).toThrow('calculated');
    updateCustomField(as, plan.id, { label: 'Package', options: ['Pro', 'Max'], required: true });
    expect(updateCustomField(as, n.id, {}).label).toBe('N');
    expect(listCustomFields(as, 'contact')[0]).toMatchObject({
      label: 'Package',
      options: ['Pro', 'Max'],
      required: true,
    });
  });
});

describe('data quality', () => {
  it('scores records and lists what is missing, old or wrong', () => {
    const { ctx, as, sam } = setup();
    expect(dataQuality(as)[0]).toMatchObject({ total: 0, score: null, complete: null });
    const old = createContact(as, { firstName: 'Olga', email: 'olga@gmial.com' });
    const met = createContact(as, { firstName: 'Met', phone: '+15555555555' });
    createDeal(as, { name: 'Late', closeDate: '2026-12-10', amount: 5 });
    createCompany(as, { name: 'test' });
    ctx.advance(200 * DAY);
    addNote(as, { body: 'Met', contactId: met.id });
    const co = createCompany(as, { name: 'Bloom', domain: 'bloom.example', industry: 'Flowers' });
    createContact(as, {
      firstName: 'ANNA',
      lastName: 'Bo2',
      email: 'anna@mail.example',
      phone: '+14155550100',
      companyId: co.id,
      ownerId: sam.id,
    });
    const [contacts, companies, deals] = dataQuality(as);
    expect(contacts).toMatchObject({
      type: 'contact',
      total: 3,
      complete: 50,
      fresh: 67,
      score: 59,
    });
    expect(contacts?.issues.map((i) => [i.label, i.records])).toEqual([
      ['No email', 1],
      ['No phone', 1],
      ['No owner', 2],
      ['No company', 2],
      ['Not touched for a while', 1],
      ['Looks wrong', 3],
    ]);
    expect(companies?.issues.find((i) => i.id === 'wrong')?.records).toBe(1);
    expect(deals?.issues.find((i) => i.id === 'wrong')?.records).toBe(1);
    expect(dataQuality(as, { days: 365 })[0]?.fresh).toBe(100);

    const list = (issue: string, limit = 100) =>
      dataQualityRecords(as, { type: 'contact', issue, limit });
    expect(list('old').items.map((r) => r.id)).toEqual([old.id]);
    expect(list('missing:email').items.map((r) => r.name)).toEqual(['Met']);
    expect(list('wrong').items.map((r) => r.wrong.map((w) => [w.field, w.suggestion]))).toEqual([
      [['email', 'olga@gmail.com']],
      [['phone', null]],
      [
        ['firstName', null],
        ['lastName', null],
      ],
    ]);
    expect(list('missing:ownerId', 1)).toMatchObject({ total: 2, items: [{ ownerName: null }] });

    const ids = list('missing:ownerId').items.map((r) => r.id);
    expect(assignOwner(as, { type: 'contact', ids: [...ids, 'x'], ownerId: sam.id })).toMatchObject(
      {
        changed: 2,
        skipped: [{ id: 'x' }],
      },
    );
    expect(list('missing:ownerId').total).toBe(0);
    expect(() => assignOwner(as, { type: 'deal', ids, ownerId: 'nobody' })).toThrow();
  });

  it('corrects mistyped email endings only when it is sure', () => {
    expect(correctedEmail('a@shop.con')).toBe('a@shop.com');
    expect(correctedEmail('Ann.B@HOTMIAL.com')).toBe('Ann.B@hotmail.com');
    for (const fine of ['a@shop.com', 'a@mail.com', 'a@gmail.com', 'nobody', '@x.con']) {
      expect(correctedEmail(fine), fine).toBeNull();
    }
  });
});

it('a ticket the AI opened says so', () => {
  const { ai } = setup();
  const t = createTicket(ai, { subject: 'Late' });
  expect(getTicket(ai, t.id).madeByAi).toBe('AI (approved by Sam)');
});

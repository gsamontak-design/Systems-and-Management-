import { describe, expect, it } from 'vitest';
import { bulkContacts } from '../src/crm/bulk.js';
import { createContact, setContactArchived } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { exportContactData } from '../src/crm/privacy.js';
import {
  addToList,
  contactLists,
  countContacts,
  createHandPickedList,
  createSegment,
  deleteSegment,
  getSegment,
  isHandPicked,
  isInSegment,
  removeFromList,
  segmentMembers,
  segmentSize,
  updateSegment,
} from '../src/crm/segments.js';
import { createScoreRule } from '../src/insights/scoring.js';
import { builtInActions } from '../src/workflows/actions.js';
import { createWorkflow } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  const [ann, bo] = ['ann', 'bo'].map((n) =>
    createContact(ctx, { email: `${n}@mail.example`, firstName: n }),
  ) as [ReturnType<typeof createContact>, ReturnType<typeof createContact>];
  const list = createHandPickedList(ctx, { name: 'VIPs' });
  return { ctx, ann, bo, list };
}

describe('hand-picked lists', () => {
  it('holds the people added by hand, as a normal segment', () => {
    const { ctx, ann, bo, list } = setup();
    expect(isHandPicked(list)).toBe(true);
    expect(list.filter).toEqual({ inList: list.id });
    expect(segmentSize(ctx, list.id)).toBe(0);
    expect(addToList(ctx, { id: list.id, contactIds: [ann.id, bo.id, ann.id] })).toEqual({
      changed: 2,
    });
    expect(addToList(ctx, { id: list.id, contactIds: [ann.id] })).toEqual({ changed: 0 });
    expect(segmentMembers(ctx, list.id).items.map((c) => c.id)).toEqual([ann.id, bo.id]);
    expect(isInSegment(ctx, list.id, ann.id)).toBe(true);
    expect(countContacts(ctx, { all: [{ not: { inList: list.id } }] })).toBe(0);
    setContactArchived(ctx, bo.id, true);
    expect(segmentSize(ctx, list.id)).toBe(1);
    expect(removeFromList(ctx, { id: list.id, contactIds: [ann.id] })).toEqual({ changed: 1 });
    expect(removeFromList(ctx, { id: list.id, contactIds: [ann.id] })).toEqual({ changed: 0 });
    expect(contactLists(ctx, bo.id)).toEqual([{ id: list.id, name: 'VIPs' }]);
    expect(contactLists(ctx, ann.id)).toEqual([]);
  });

  it('can be renamed but not given rules, and rule lists take nobody by hand', () => {
    const { ctx, ann, list } = setup();
    const rules = { all: [{ field: 'email', op: 'is_not_empty' }] };
    expect(updateSegment(ctx, list.id, { name: 'Best' })).toMatchObject({
      name: 'Best',
      filter: { inList: list.id },
    });
    expect(() => updateSegment(ctx, list.id, { filter: rules })).toThrow('hand-picked');
    expect(() => createHandPickedList(ctx, { name: 'Best' })).toThrow('already exists');
    expect(() => createHandPickedList(ctx, { name: ' ' })).toThrow();
    const ruled = createSegment(ctx, { name: 'All', filter: rules });
    expect(isHandPicked(ruled)).toBe(false);
    for (const change of [addToList, removeFromList]) {
      expect(() => change(ctx, { id: ruled.id, contactIds: [ann.id] })).toThrow('by its rules');
      expect(() => change(ctx, { id: list.id, contactIds: ['nobody'] })).toThrow();
      expect(() => change(ctx, { id: list.id, contactIds: [] })).toThrow();
    }
    for (const id of ['gone', ruled.id]) {
      expect(() => countContacts(ctx, { inList: id })).toThrow('no hand-picked list');
    }
  });

  it("can't be deleted while a list, score rule or automation uses it", () => {
    const { ctx, ann, list } = setup();
    addToList(ctx, { id: list.id, contactIds: [ann.id] });
    const other = createSegment(ctx, { name: 'Not VIP', filter: { not: { inList: list.id } } });
    expect(isHandPicked(other)).toBe(false);
    expect(() => {
      deleteSegment(ctx, list.id);
    }).toThrow('"Not VIP" uses this list');
    deleteSegment(ctx, other.id);
    deleteSegment(ctx, list.id);
    expect(() => getSegment(ctx, list.id)).toThrow();
    expect(contactLists(ctx, ann.id)).toEqual([]);

    const scored = createHandPickedList(ctx, { name: 'Scored' });
    createScoreRule(ctx, { name: 'VIP points', filter: { inList: scored.id }, points: 5 });
    expect(() => {
      deleteSegment(ctx, scored.id);
    }).toThrow('"VIP points" uses this list');
    const used = createHandPickedList(ctx, { name: 'Used' });
    createWorkflow(ctx, builtInActions(), {
      name: 'Check VIP',
      definition: {
        trigger: { type: 'manual' },
        entry: 'c',
        nodes: [{ id: 'c', type: 'condition', filter: { inList: used.id }, yes: null, no: null }],
      },
    });
    expect(() => {
      deleteSegment(ctx, used.id);
    }).toThrow('"Check VIP" uses this list');
  });

  it('bulk add, merge without duplicates, and the person data export', () => {
    const { ctx, ann, bo, list } = setup();
    const second = createHandPickedList(ctx, { name: 'Second' });
    const ids = [ann.id, bo.id];
    expect(
      bulkContacts(ctx, { ids: [...ids, 'gone'], change: { kind: 'list', segmentId: list.id } }),
    ).toMatchObject({ changed: 2, skipped: [{ id: 'gone' }] });
    const ruled = createSegment(ctx, {
      name: 'All',
      filter: { field: 'email', op: 'is_not_empty' },
    });
    expect(() => bulkContacts(ctx, { ids, change: { kind: 'list', segmentId: ruled.id } })).toThrow(
      'by its rules',
    );
    addToList(ctx, { id: second.id, contactIds: [bo.id] });
    mergeContacts(ctx, ann.id, bo.id);
    expect(contactLists(ctx, ann.id).map((l) => l.name)).toEqual(['Second', 'VIPs']);
    expect(segmentSize(ctx, list.id)).toBe(1);
    expect(exportContactData(ctx, ann.id).handPickedLists).toMatchObject([
      { name: 'Second' },
      { name: 'VIPs' },
    ]);
  });
});

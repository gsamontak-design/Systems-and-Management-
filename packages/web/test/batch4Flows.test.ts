import { describe, expect, it } from 'vitest';
import { compareFlows, settingText } from '../src/compareFlows.js';
import {
  describeTrigger,
  groupFrame,
  moveGroup,
  newStep,
  problems,
  removeStep,
  type Definition,
} from '../src/flow.js';
import { addNote, noteItems, removeItem } from '../src/screens/FlowNotes.js';

const at = { x: 0, y: 0 };
const base = (): Definition => ({
  trigger: { type: 'event', eventType: 'form.submitted' },
  entry: 'a',
  nodes: [
    {
      ...newStep('action', 'a', at, 'create_task'),
      params: { title: 'Call', dueInDays: 1 },
      next: 'b',
    },
    { ...newStep('wait', 'b', { x: 0, y: 150 }), next: 'c' },
    { ...newStep('approval', 'c', { x: 0, y: 300 }), approved: null, rejected: null },
  ],
});

describe('comparing two versions', () => {
  it('says nothing when only the boxes moved', () => {
    const d = base();
    const moved = { ...d, nodes: d.nodes.map((n) => ({ ...n, ui: { x: 9, y: 9 } })) };
    expect(compareFlows(d, moved)).toEqual([]);
  });

  it('puts every real change in plain words', () => {
    const before = base();
    const after = base();
    after.trigger = {
      type: 'event',
      eventType: 'page.viewed',
      rules: [{ field: 'url', op: 'contains', compare: '/prices' }],
      atLeast: { times: 3, withinDays: 7 },
    };
    after.exitOn = ['email.replied'];
    after.reenroll = { after: { days: 30 } };
    after.nodes = [
      {
        ...newStep('action', 'a', at, 'create_task'),
        params: { title: 'Call', dueInDays: 3 },
        next: 'd',
      },
      { ...newStep('approval', 'c', at), question: 'Sure?', approved: null, rejected: null },
      { ...newStep('wait', 'd', at), duration: { hours: 2 }, next: 'c' },
    ];
    after.notes = [{ id: 'n', text: 'Ask Ann first', ui: at }];
    expect(compareFlows(before, after, { create_task: 'Create a task' })).toEqual([
      {
        what: 'What starts it',
        before: 'When form.submitted happens',
        after: 'When page.viewed happens 3 times in 7 days, if url contains /prices',
      },
      { what: 'Stops when they', before: 'nothing', after: 'email.replied' },
      { what: 'Goes through again', before: 'no', after: 'yes, after 30 days' },
      { what: 'Step taken out', before: 'Wait 1 day', after: null },
      { what: '“Create a task: Call”: Due in days', before: '1', after: '3' },
      {
        what: '“Create a task: Call”: next step',
        before: '“Wait 1 day”',
        after: '“Wait 2 hours”',
      },
      { what: '“Ask: Sure?”: Asks', before: 'Go ahead?', after: 'Sure?' },
      { what: 'New step', before: null, after: 'Wait 2 hours' },
      { what: 'Notes on the canvas', before: 'nothing', after: 'Ask Ann first' },
    ]);
  });

  it('compares each kind of step', () => {
    const one = (step: Definition['nodes'][number]): Definition => ({
      trigger: { type: 'manual' },
      entry: 'x',
      nodes: [step],
    });
    const diff = (a: Definition['nodes'][number], b: Definition['nodes'][number]) =>
      compareFlows(one(a), one(b)).map((c) => c.what);
    const cond = newStep('condition', 'x', at);
    expect(diff(cond, { ...cond, filter: { field: 'email', op: 'neq', value: 'x' } })).toEqual([
      '“If / otherwise”: If',
    ]);
    const until = { ...newStep('wait_until', 'x', at), date: '2027-01-01' };
    expect(diff(until, { ...until, at: '10:00', ifPassed: 'leave' })).toHaveLength(2);
    const event = newStep('wait_for_event', 'x', at);
    expect(diff(event, { ...event, eventType: 'email.clicked' })).toHaveLength(1);
    const split = newStep('split', 'x', at);
    expect(
      diff(split, { ...split, branches: [...split.branches, { weight: 1, next: null }] }),
    ).toHaveLength(1);
    const branch = newStep('branch', 'x', at);
    expect(
      diff({ ...branch, cases: [...branch.cases, ...branch.cases] }, { ...branch, value: '{{a}}' }),
    ).toHaveLength(3);
    expect(diff(cond, split)).toEqual(['Step replaced']);
    expect(
      compareFlows(one(cond), {
        ...one(cond),
        trigger: { type: 'feed', url: 'a', segmentId: 'b' },
      }),
    ).toHaveLength(1);
  });

  it('reads any setting out', () => {
    expect(settingText({ and: [{ field: 'custom.vip', op: 'eq', value: true }] })).toBe(
      'Vip is yes',
    );
    expect(
      settingText({
        or: [
          { field: 'a', op: 'odd_one' },
          { field: 'b', op: 'is_empty' },
        ],
      }),
    ).toBe('A odd one or B is empty');
    expect(settingText({ toName: 'x', gone: undefined, list: [] })).toBe(
      'To name: x; List: nothing',
    );
  });
});

describe('notes and groups', () => {
  it('moves a group together and forgets steps that go', () => {
    const d: Definition = { ...base(), groups: [{ id: 'g', name: 'Calls', steps: ['a', 'b'] }] };
    const group = d.groups?.[0] ?? { id: '', name: '', steps: [] };
    expect(groupFrame(d, group)).toEqual({ x: -20, y: -16, width: 260, height: 312 });
    const moved = moveGroup(d, 'g', { x: 100, y: 10 });
    expect(moved.nodes.map((n) => n.ui)).toEqual([
      { x: 100, y: 10 },
      { x: 100, y: 160 },
      { x: 0, y: 300 },
    ]);
    expect(moveGroup(d, 'nope', { x: 1, y: 1 })).toEqual(d);
    expect(removeStep(d, 'a').groups).toEqual([{ id: 'g', name: 'Calls', steps: ['b'] }]);
    expect(removeStep(removeStep(d, 'a'), 'b').groups).toEqual([]);
    expect(groupFrame(d, { id: 'q', name: 'q', steps: ['gone'] })).toBeNull();
    expect(noteItems(d, [{ id: 'frame:g', selected: true, measured: { width: 1 } }])).toMatchObject(
      [{ id: 'frame:g', selected: true, zIndex: -2000 }],
    );
    expect(removeItem(d, 'frame:g').groups).toBeUndefined();
  });

  it('adds notes beside the steps, and asks for words in an empty one', () => {
    const one = addNote(base());
    expect(one.key).toBe('note:note-1');
    const two = addNote(one.def);
    expect(two.def.notes?.map((n) => n.id)).toEqual(['note-1', 'note-2']);
    expect(removeItem(two.def, 'note:note-1').notes?.map((n) => n.id)).toEqual(['note-2']);
    const empty = { ...base(), notes: [{ id: 'n', text: ' ', ui: at }] };
    expect(problems({ ...empty, groups: [{ id: 'g', name: '', steps: ['a'] }] })).toEqual([
      'Write something in the empty note.',
      'Give the group a name.',
    ]);
  });

  it('asks for the missing part of an “Only when”', () => {
    const d = base();
    d.trigger = { type: 'event', eventType: 'a.b', rules: [{ field: 'url', op: 'contains' }] };
    expect(problems(d)).toEqual(['Fill in what the “Only when” detail should be.']);
    expect(describeTrigger(d.trigger)).toContain('if url contains');
  });
});

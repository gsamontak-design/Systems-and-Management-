import { describe, expect, it } from 'vitest';
import { builtInActions, validateDefinition } from '@sam/core';
import {
  addStep,
  connect,
  describeCase,
  describeStep,
  describeTrigger,
  disconnect,
  durationText,
  emptyDefinition,
  freshId,
  layout,
  moveStep,
  newStep,
  outlets,
  problems,
  removeStep,
  runMarks,
  runSummary,
  setOutlet,
  START,
  toCanvas,
  updateStep,
  type Definition,
  type StepType,
} from '../src/flow.js';
import { makeCtx } from '../../core/test/helpers.js';

const at = { x: 0, y: 0 };

/** The same workflow with no saved places, as the AI writes them. */
const bare = (d: Definition): Definition => ({
  ...d,
  nodes: d.nodes.map(({ ui: _ui, ...n }) => n),
});

/** Builds the follow-up automation the way a person would on the canvas. */
function drawn(): Definition {
  let def = emptyDefinition();
  def = addStep(def, newStep('action', 'call', at, 'create_task'));
  def = updateStep(def, 'call', { params: { title: 'Call them' } });
  def = addStep(def, newStep('wait', 'pause', at));
  def = addStep(def, newStep('condition', 'lead', at));
  def = addStep(def, newStep('approval', 'ok', at));
  def = connect(def, 'call', 'next', 'pause');
  def = connect(def, 'pause', 'next', 'lead');
  def = connect(def, 'lead', 'yes', 'ok');
  return def;
}

describe('the workflow canvas', () => {
  it('builds definitions that SAM accepts', () => {
    const def = drawn();
    expect(def.entry).toBe('call');
    expect(problems(def)).toEqual([]);
    expect(() => validateDefinition(makeCtx(), def, builtInActions())).not.toThrow();
    // Every kind of step starts out valid once it is linked in.
    const kinds: StepType[] = [
      'action',
      'wait',
      'condition',
      'wait_for_event',
      'split',
      'branch',
      'approval',
    ];
    for (const kind of kinds) {
      const one = addStep(emptyDefinition(), newStep(kind, 'only', at));
      const fixed =
        kind === 'action'
          ? updateStep(one, 'only', { params: { title: 'Hello' } })
          : kind === 'branch'
            ? updateStep(one, 'only', { value: '{{lastName}}' })
            : one;
      expect(() => validateDefinition(makeCtx(), fixed, builtInActions())).not.toThrow();
    }
  });

  it('draws boxes and arrows, with a start box for the trigger', () => {
    const { nodes, edges } = toCanvas(drawn());
    expect(nodes.map((n) => n.id)).toEqual([START, 'call', 'pause', 'lead', 'ok']);
    expect(nodes[0]?.step).toBeNull();
    expect(edges.map((e) => `${e.source}:${e.sourceHandle}>${e.target}:${e.label}`)).toEqual([
      'start:next>call:',
      'call:next>pause:',
      'pause:next>lead:',
      'lead:yes>ok:yes',
    ]);
    // Rows by distance from the start; a saved place wins.
    const moved = moveStep(bare(drawn()), 'ok', { x: 10.4, y: 99.6 });
    const places = layout(moved);
    expect(places.get('call')).toEqual({ x: 0, y: 150 });
    expect(places.get('lead')).toEqual({ x: 0, y: 450 });
    expect(places.get('ok')).toEqual({ x: 10, y: 100 });
    expect(toCanvas(moved, { x: 5, y: 5 }).nodes[0]?.position).toEqual({ x: 5, y: 5 });
    // Loose steps are placed below the rest; arrows to missing steps are not drawn.
    const noUi = bare(addStep(drawn(), newStep('wait', 'loose', at)));
    expect(layout(noUi).get('loose')).toEqual({ x: 0, y: 750 });
    const broken = { ...noUi, entry: 'gone' };
    expect(toCanvas(broken).edges.some((e) => e.source === START)).toBe(false);
  });

  it('connects, disconnects and removes steps', () => {
    let def = drawn();
    expect(connect(def, 'call', 'next', START)).toBe(def);
    expect(connect(def, 'call', 'next', 'call')).toBe(def);
    expect(connect(def, START, 'next', 'pause').entry).toBe('pause');
    expect(disconnect(def, START, 'next')).toBe(def);
    def = disconnect(def, 'lead', 'yes');
    expect(problems(def)).toEqual(['“Ask: Go ahead?” is not connected to anything before it.']);
    def = removeStep(def, 'pause');
    expect(def.nodes.find((n) => n.id === 'call')).toMatchObject({ next: null });
    def = removeStep(def, 'call');
    expect(def.entry).toBe('lead');
    expect(problems(removeStep(removeStep(def, 'lead'), 'ok'))).toEqual(['Add at least one step.']);
    expect(problems({ ...def, entry: 'nope' })).toEqual([
      'Connect the start box to the first step.',
    ]);
    expect(problems({ ...drawn(), trigger: { type: 'event', eventType: ' ' } })).toEqual([
      'Choose what starts the automation.',
    ]);
    expect(freshId(drawn())).toBe('step-5');
    expect(freshId({ ...drawn(), nodes: [newStep('wait', 'step-1', at)] })).toBe('step-2');
  });

  it('knows every path out of every kind of step', () => {
    const split = newStep('split', 's', at);
    expect(outlets(split).map((o) => o.label)).toEqual(['A 50%', 'B 50%']);
    const pointed = setOutlet(split, 'branch-1', 'x');
    expect(outlets(pointed)[1]?.target).toBe('x');
    expect(setOutlet(split, 'branch-9', 'x')).toBe(split);
    expect(setOutlet(split, 'next', 'x')).toBe(split);
    const unnamed = {
      ...split,
      branches: split.branches.map(({ weight, next }) => ({ weight, next })),
    };
    expect(outlets(unnamed).map((o) => o.label)).toEqual(['A 50%', 'B 50%']);
    const act = { ...newStep('action', 'a', at), onError: null };
    expect(outlets(act).map((o) => o.label)).toEqual(['then', 'if it fails']);
    expect(outlets(setOutlet(act, 'onError', 'z'))[1]?.target).toBe('z');
    const plainAct = newStep('action', 'p', at);
    expect(setOutlet(plainAct, 'onError', 'z')).toBe(plainAct);
    const branch = newStep('branch', 'b', at);
    const two = {
      ...branch,
      cases: [
        ...branch.cases,
        { op: 'is_empty' as const, next: null },
        { op: 'more_than' as const, compare: '5', label: 'Big', next: null },
      ],
    };
    expect(outlets(two).map((o) => o.label)).toEqual(['is', 'is empty', 'Big', 'otherwise']);
    expect(outlets(setOutlet(two, 'case-1', 'x'))[1]?.target).toBe('x');
    expect(outlets(setOutlet(two, 'otherwise', 'y')).at(-1)?.target).toBe('y');
    expect(setOutlet(two, 'case-9', 'x')).toBe(two);
    expect(setOutlet(two, 'next', 'x')).toBe(two);
    expect(describeCase({ op: 'weird' as never, compare: 'x', next: null })).toBe('weird x');
    for (const [kind, handles] of [
      ['action', ['next']],
      ['wait', ['next']],
      ['condition', ['yes', 'no']],
      ['wait_for_event', ['happened', 'timeout']],
      ['approval', ['approved', 'rejected']],
    ] as const) {
      const step = newStep(kind, 'a', at);
      expect(outlets(step).map((o) => o.handle)).toEqual(handles);
      for (const h of handles) {
        expect(outlets(setOutlet(step, h, 'b')).find((o) => o.handle === h)?.target).toBe('b');
      }
      expect(setOutlet(step, 'bogus', 'b')).toBe(step);
    }
  });

  it('describes steps and triggers in plain words', () => {
    const task = newStep('action', 'a', at, 'create_task');
    expect(describeStep(task)).toBe('create task');
    expect(describeStep(task, { create_task: 'Create task' })).toBe('Create task');
    expect(describeStep({ ...task, params: { title: 'Call' } })).toBe('create task: Call');
    expect(describeStep({ ...task, label: 'Ring them' })).toBe('Ring them');
    expect(describeStep({ id: 'x', type: 'action', action: 'send_email', next: null })).toBe(
      'send email',
    );
    expect(describeStep(newStep('wait', 'w', at))).toBe('Wait 1 day');
    expect(describeStep(newStep('condition', 'c', at))).toBe('If / otherwise');
    expect(describeStep(newStep('wait_for_event', 'e', at))).toBe(
      'Wait up to 3 days for email.opened',
    );
    expect(describeStep(newStep('split', 's', at))).toBe('A/B split (50% / 50%)');
    expect(describeStep(newStep('approval', 'p', at))).toBe('Ask: Go ahead?');
    expect(describeStep(newStep('branch', 'b', at))).toBe('Choose a path by …');
    expect(describeStep({ ...newStep('branch', 'b', at), value: '{{x}}' })).toBe(
      'Choose a path by {{x}}',
    );
    expect(durationText({ days: 2, hours: 1, minutes: 5 })).toBe('2 days 1 hour 5 minutes');
    expect(durationText({ hours: 3 })).toBe('3 hours');
    expect(durationText({ minutes: 1 })).toBe('1 minute');
    expect(durationText({})).toBe('0 minutes');
    expect(durationText(undefined)).toBe('');
    expect(describeTrigger({ type: 'manual' })).toBe('Started by hand');
    expect(describeTrigger({ type: 'event', eventType: 'form.submitted' })).toBe(
      'When form.submitted happens',
    );
  });
});

describe('run results', () => {
  const def: Definition = {
    trigger: { type: 'manual' },
    entry: 'a',
    nodes: [
      { id: 'a', type: 'action', action: 'create_task', params: { title: 'Call' }, next: 'w' },
      { id: 'w', type: 'wait', duration: { days: 2 }, next: 'b' },
      { id: 'b', type: 'action', action: 'send_email', next: null },
    ],
  };
  const labels = { create_task: 'Create a task' };

  it('marks each step that ran, waited or failed', () => {
    const marks = runMarks([
      { nodeId: null, outcome: 'enrolled', detail: {} },
      { nodeId: 'a', outcome: 'done', detail: {} },
      { nodeId: 'w', outcome: 'waiting', detail: {} },
      { nodeId: 'b', outcome: 'retrying', detail: {} },
      { nodeId: 'b', outcome: 'failed', detail: {} },
      { nodeId: null, outcome: 'completed', detail: {} },
    ]);
    expect([...marks]).toEqual([
      ['a', 'ok'],
      ['w', 'wait'],
      ['b', 'bad'],
    ]);
  });

  it('says where a run got to', () => {
    expect(runSummary('completed', [], def)).toBe('Finished: every step ran.');
    expect(
      runSummary('active', [{ nodeId: 'w', outcome: 'waiting', detail: {} }], def, labels),
    ).toBe('Now waiting at “Wait 2 days”. SAM carries on from there by itself.');
    expect(runSummary('active', [], def)).toContain('waiting at a step');
    expect(
      runSummary(
        'failed',
        [{ nodeId: 'a', outcome: 'failed', detail: { error: 'no mailbox' } }],
        def,
        labels,
      ),
    ).toBe('Stopped at “Create a task: Call”: no mailbox');
    expect(
      runSummary('failed', [{ nodeId: 'x', outcome: 'failed', detail: { reason: 'gone' } }], def),
    ).toBe('Stopped at a step: gone');
    expect(runSummary('failed', [], def)).toBe('Stopped at a step.');
    expect(runSummary('exited', [], def)).toBe('Stopped early: they met the stop rule.');
  });
});

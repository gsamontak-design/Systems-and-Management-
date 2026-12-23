import { describe, expect, it } from 'vitest';
import type { Definition, Step } from '../src/flow.js';
import { insertAfter, moveUp, stepList, swapWithNext, takeOut } from '../src/flowList.js';

const wait = (id: string, next: string | null, y = 0): Step => ({
  ...{ id, type: 'wait', duration: { days: 1 }, next, ui: { x: 0, y } },
});
const act = (id: string, next: string | null, onError?: string | null): Step => ({
  ...{ id, type: 'action', action: 'add_note', next },
  ...(onError === undefined ? {} : { onError }),
});
const def = (...nodes: Step[]): Definition => ({
  ...{ trigger: { type: 'manual' }, entry: nodes[0]?.id ?? '', nodes },
});
const order = (d: Definition) => stepList(d).map((s) => s.step.id);

describe('an automation as a list', () => {
  const line = def(wait('a', 'b', 1), wait('b', 'c', 2), wait('c', null, 3));

  it('is in the order it runs, and says what can trade places', () => {
    const shuffled = { ...line, nodes: [...line.nodes].reverse() };
    expect(stepList(shuffled).map((s) => [s.step.id, s.up, s.down])).toEqual([
      ['a', false, true],
      ['b', true, true],
      ['c', true, false],
    ]);
  });

  it('moves steps up and down, with their places on the drawing', () => {
    const down = swapWithNext(line, 'a');
    expect(down.entry).toBe('b');
    expect(order(down)).toEqual(['b', 'a', 'c']);
    expect(stepList(down).map((s) => s.step.ui?.y)).toEqual([1, 2, 3]);
    expect(order(moveUp(line, 'c'))).toEqual(['a', 'c', 'b']);
    expect(moveUp(down, 'a')).toEqual(line);
    expect(swapWithNext(line, 'c')).toBe(line);
    expect(moveUp(line, 'a')).toBe(line);
  });

  it('lists the paths of a choice under it, and leaves joins alone', () => {
    const choice: Step = { id: 'if', type: 'condition', filter: {}, yes: 'y', no: 'n' };
    const d = def(act('a', 'if'), choice, act('y', 'end'), act('n', 'end'), act('end', null));
    expect(stepList(d).map((s) => [s.step.id, s.depth, s.path, s.up, s.down])).toEqual([
      ['a', 0, '', false, false],
      ['if', 0, '', false, false],
      ['y', 1, 'yes', false, false],
      ['end', 1, '', false, false],
      ['n', 1, 'no', false, false],
    ]);
    expect(swapWithNext(d, 'y')).toBe(d);
  });

  it('keeps the way out for a failure, shows loose steps, and survives a loop', () => {
    const d = def(act('a', 'b', 'x'), act('b', null), act('x', null), act('lost', null));
    expect(order(swapWithNext(d, 'a'))).toEqual(['b', 'a', 'x', 'lost']);
    expect(stepList(d).at(-1)).toMatchObject({ loose: true });
    const loop = def(wait('a', 'b'), wait('b', 'a'));
    expect(order(loop)).toEqual(['a', 'b']);
    expect(swapWithNext(loop, 'a')).toBe(loop);
  });

  it('puts a step in between, and joins the ends when one goes', () => {
    const more = insertAfter(line, 'a', wait('new', null));
    expect(order(more)).toEqual(['a', 'new', 'b', 'c']);
    expect(order(insertAfter(line, 'c', wait('new', null)))).toEqual(['a', 'b', 'c', 'new']);
    expect(order(takeOut(more, 'new'))).toEqual(['a', 'b', 'c']);
    expect(order(takeOut(line, 'a'))).toEqual(['b', 'c']);
    expect(order(takeOut(line, 'c'))).toEqual(['a', 'b']);
  });
});

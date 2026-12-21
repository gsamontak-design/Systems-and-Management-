import { describe, expect, it } from 'vitest';
import {
  addStep,
  describeStep,
  emptyDefinition,
  newStep,
  problems,
  setOutlet,
} from '../src/flow.js';

const at = { x: 0, y: 0 };

describe('the newer steps on the canvas', () => {
  it('waits until a date', () => {
    const step = newStep('wait_until', 'u', at);
    expect(describeStep(step)).toBe('Wait until …');
    expect(describeStep({ ...step, date: '2027-01-01', offsetDays: 1 })).toBe(
      'Wait until 1 day after 2027-01-01',
    );
    expect(
      describeStep({ ...step, date: undefined, field: 'custom.next_visit', offsetDays: -3 }),
    ).toBe('Wait until 3 days before their next visit');
    expect(setOutlet(step, 'next', 'x')).toMatchObject({ next: 'x' });
    expect(setOutlet(step, 'yes', 'x')).toBe(step);
    expect(problems(addStep(emptyDefinition(), step))).toEqual([
      'Choose the date for “Wait until …”.',
    ]);
    expect(problems(addStep(emptyDefinition(), { ...step, date: '2027-01-01' }))).toEqual([]);
  });

  it('asks what a repeat should do', () => {
    const step = newStep('action', 'r', at, 'for_each');
    expect(problems(addStep(emptyDefinition(), step))).toEqual([
      'Choose what “Repeat for each item” should do.',
    ]);
    const done = { ...step, params: { list: 'a', action: 'add_note' } };
    expect(problems(addStep(emptyDefinition(), done))).toEqual([]);
  });
});

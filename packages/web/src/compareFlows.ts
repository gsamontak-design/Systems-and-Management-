import {
  describeStep,
  describeTrigger,
  durationText,
  outlets,
  type Definition,
  type Duration,
  type Step,
} from './flow.js';

/** One difference between two versions of an automation. No `before`: new. No `after`: gone. */
export interface Change {
  what: string;
  before: string | null;
  after: string | null;
}

const words = (key: string): string =>
  key
    .replace(/^custom\./, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

const OPS: Record<string, string> = {
  eq: 'is',
  neq: 'is not',
  ne: 'is not',
  gt: 'is more than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  equals: 'is',
  contains: 'contains',
  is_empty: 'is empty',
  not_empty: 'is not empty',
  more_than: 'is more than',
  less_than: 'is less than',
};

/** Any setting as something a person can read. */
export function settingText(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'nothing';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    return value.length === 0 ? 'nothing' : value.map(settingText).join(', ');
  }
  const o = value as Record<string, unknown>;
  if (typeof o.field === 'string' && typeof o.op === 'string') {
    const than = o.value ?? o.compare;
    return `${words(o.field)} ${OPS[o.op] ?? o.op.replaceAll('_', ' ')}${than === undefined ? '' : ` ${settingText(than)}`}`;
  }
  for (const [key, joiner] of [
    ['and', ' and '],
    ['or', ' or '],
  ] as const) {
    const list = o[key];
    if (Array.isArray(list)) return list.map(settingText).join(joiner);
  }
  return Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${words(k)}: ${settingText(v)}`)
    .join('; ');
}

const same = (a: unknown, b: unknown): boolean => settingText(a) === settingText(b);

/** A step's own settings under names people know; its paths are compared apart. */
function settings(step: Step): Record<string, string> {
  const out: Record<string, string> = {};
  if (step.label !== undefined) out['Its name'] = step.label;
  switch (step.type) {
    case 'action':
      for (const [k, v] of Object.entries(step.params ?? {})) out[words(k)] = settingText(v);
      out['AI words wait for your OK'] = step.aiReview === false ? 'no' : 'yes';
      break;
    case 'wait':
      out['How long'] = durationText(step.duration);
      break;
    case 'wait_until':
      out.Until = describeStep({ ...step, label: '' });
      out.At = step.at ?? '09:00';
      out['If the day has passed'] = step.ifPassed === 'continue' ? 'carry on' : 'leave';
      break;
    case 'condition':
      out.If = settingText(step.filter);
      break;
    case 'wait_for_event':
      out.For = step.eventType;
      out['Up to'] = durationText(step.within);
      break;
    case 'split':
      out.Shares = step.branches.map((b) => `${String(b.weight)}%`).join(' / ');
      break;
    case 'branch':
      out['Looks at'] = step.value;
      out.Rules = outlets(step)
        .slice(0, -1)
        .map((o) => o.label)
        .join(', ');
      break;
    case 'approval':
      out.Asks = step.question;
      out.Waits = durationText(step.within ?? { days: 7 });
      break;
  }
  return out;
}

/**
 * What is different between two versions, in plain words. Where a box sits on the canvas is
 * left out: it changes nothing about what the automation does.
 */
export function compareFlows(
  before: Definition,
  after: Definition,
  labels: Record<string, string> = {},
): Change[] {
  const out: Change[] = [];
  const add = (what: string, b: string | null, a: string | null) => {
    if (b !== a) out.push({ what, before: b, after: a });
  };
  add('What starts it', describeTrigger(before.trigger), describeTrigger(after.trigger));
  if (
    describeTrigger(before.trigger) === describeTrigger(after.trigger) &&
    !same(before.trigger, after.trigger)
  ) {
    add('Details of the start', settingText(before.trigger), settingText(after.trigger));
  }
  add('Stops when they', settingText(before.exitOn), settingText(after.exitOn));
  add('Leaves once', settingText(before.exitWhen), settingText(after.exitWhen));
  const again = (d: { after: Duration } | undefined) =>
    d === undefined ? 'no' : `yes, after ${durationText(d.after)}`;
  add('Goes through again', again(before.reenroll), again(after.reenroll));

  const nameIn = (def: Definition, id: string | null): string => {
    const step = def.nodes.find((n) => n.id === id);
    return step === undefined ? 'the end' : `“${describeStep(step, labels)}”`;
  };
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const kept = new Set(after.nodes.map((n) => n.id));
  // A path counts as changed when it leads to another step, not when that step was renamed.
  const path = (what: string, b: string | null, a: string | null) => {
    if (b !== a) add(what, nameIn(before, b), nameIn(after, a));
  };
  path('First step', before.entry === '' ? null : before.entry, after.entry);
  for (const n of before.nodes) {
    if (!kept.has(n.id)) add('Step taken out', describeStep(n, labels), null);
  }
  for (const n of after.nodes) {
    const was = old.get(n.id);
    const title = describeStep(n, labels);
    if (was === undefined) {
      add('New step', null, title);
      continue;
    }
    const kind = (s: Step) => (s.type === 'action' ? s.action : s.type);
    if (kind(was) !== kind(n)) {
      add('Step replaced', describeStep(was, labels), title);
      continue;
    }
    const [a, b] = [settings(was), settings(n)];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      add(`“${title}”: ${key}`, a[key] ?? 'nothing', b[key] ?? 'nothing');
    }
    const [from, to] = [outlets(was), outlets(n)];
    for (const o of to) {
      const p = from.find((x) => x.handle === o.handle);
      path(
        `“${title}”: ${o.label === 'then' ? 'next step' : `path “${o.label}”`}`,
        p?.target ?? null,
        o.target,
      );
    }
    if (from.length > to.length) {
      add(`“${title}”: paths`, String(from.length), String(to.length));
    }
  }
  const notes = (d: Definition) => settingText((d.notes ?? []).map((x) => x.text));
  add('Notes on the canvas', notes(before), notes(after));
  const groups = (d: Definition) => settingText((d.groups ?? []).map((g) => g.name));
  add('Groups on the canvas', groups(before), groups(after));
  return out;
}

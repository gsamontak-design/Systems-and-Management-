/**
 * The drag-and-drop canvas and SAM's workflow format, kept in step.
 *
 * A workflow is plain JSON (a trigger, an entry step and a list of steps that point at each
 * other). The canvas shows each step as a box with one outlet per path ("next", "yes"/"no",
 * "approved"/"rejected"...), and every edit here returns a new definition, so the JSON stays
 * the single source of truth and SAM checks it in full when it is saved.
 */

export interface Duration {
  days?: number;
  hours?: number;
  minutes?: number;
}
export interface Position {
  x: number;
  y: number;
}

interface Base {
  id: string;
  label?: string;
  ui?: Position;
}
export type Step =
  | (Base & {
      type: 'action';
      action: string;
      params?: Record<string, unknown>;
      next: string | null;
      /** The "if it fails" path; left out, a failure ends the run. */
      onError?: string | null | undefined;
      /** False: an owner lets words the AI wrote go out without a person reading them first. */
      aiReview?: false | undefined;
    })
  | (Base & { type: 'wait'; duration: Duration; next: string | null })
  | (Base & {
      type: 'wait_until';
      /** A fixed day, or a date field such as "custom.renewal": one of the two. */
      date?: string | undefined;
      field?: string | undefined;
      offsetDays?: number | undefined;
      at?: string | undefined;
      ifPassed: 'continue' | 'leave';
      next: string | null;
    })
  | (Base & { type: 'condition'; filter: unknown; yes: string | null; no: string | null })
  | (Base & {
      type: 'wait_for_event';
      eventType: string;
      within: Duration;
      happened: string | null;
      timeout: string | null;
    })
  | (Base & {
      type: 'split';
      branches: { label?: string; weight: number; next: string | null }[];
    })
  | (Base & {
      type: 'branch';
      value: string;
      cases: BranchCase[];
      otherwise: string | null;
    })
  | (Base & {
      type: 'approval';
      question: string;
      within?: Duration;
      approved: string | null;
      rejected: string | null;
    });
export type StepType = Step['type'];

export const BRANCH_OPS = [
  ['equals', 'is'],
  ['contains', 'contains'],
  ['is_empty', 'is empty'],
  ['not_empty', 'is not empty'],
  ['more_than', 'is more than'],
  ['less_than', 'is less than'],
] as const;
export type BranchOp = (typeof BRANCH_OPS)[number][0];
export interface BranchCase {
  op: BranchOp;
  compare?: string;
  label?: string;
  next: string | null;
}

/** "is "Wedding"", for a path's label. */
export function describeCase(c: BranchCase): string {
  if (c.label !== undefined && c.label !== '') return c.label;
  const words = BRANCH_OPS.find(([op]) => op === c.op)?.[1] ?? c.op;
  return c.op === 'is_empty' || c.op === 'not_empty' ? words : `${words} ${c.compare ?? ''}`.trim();
}

/** A detail of what happened that has to fit, e.g. its web address. */
export interface EventRule {
  field: string;
  op: BranchOp;
  compare?: string;
}

export type Trigger =
  | { type: 'manual' }
  | {
      type: 'event';
      eventType: string;
      where?: Record<string, string | number | boolean>;
      rules?: EventRule[];
      atLeast?: { times: number; withinDays: number };
    }
  | {
      type: 'schedule';
      every: 'hour' | 'day' | 'week' | 'month';
      at?: string;
      weekday?: number;
      dayOfMonth?: number;
      segmentId: string;
    }
  | { type: 'date'; field: string; daysBefore?: number; yearly?: boolean; at?: string }
  | { type: 'feed'; url: string; segmentId: string };

/** A note stuck on the canvas. It does nothing when the automation runs. */
export interface Note {
  id: string;
  text: string;
  ui: Position;
}
/** Steps shown in one named frame. */
export interface Group {
  id: string;
  name: string;
  steps: string[];
}

export interface Definition {
  trigger: Trigger;
  entry: string;
  nodes: Step[];
  reenroll?: { after: Duration };
  exitWhen?: unknown;
  exitOn?: string[];
  notes?: Note[];
  groups?: Group[];
}

/** The start box on the canvas: it is the trigger, and its one outlet is the entry step. */
export const START = 'start';

export interface Outlet {
  /** The handle id on the canvas. */
  handle: string;
  label: string;
  target: string | null;
}

/** The paths out of a step, in the order they are drawn. */
export function outlets(step: Step): Outlet[] {
  switch (step.type) {
    case 'action':
      return [
        { handle: 'next', label: 'then', target: step.next },
        ...(step.onError === undefined
          ? []
          : [{ handle: 'onError', label: 'if it fails', target: step.onError }]),
      ];
    case 'wait':
    case 'wait_until':
      return [{ handle: 'next', label: 'then', target: step.next }];
    case 'condition':
      return [
        { handle: 'yes', label: 'yes', target: step.yes },
        { handle: 'no', label: 'no', target: step.no },
      ];
    case 'wait_for_event':
      return [
        { handle: 'happened', label: 'it happened', target: step.happened },
        { handle: 'timeout', label: 'it didn’t', target: step.timeout },
      ];
    case 'split':
      return step.branches.map((b, i) => ({
        handle: `branch-${String(i)}`,
        label: `${b.label ?? String.fromCharCode(65 + i)} ${String(b.weight)}%`,
        target: b.next,
      }));
    case 'branch':
      return [
        ...step.cases.map((c, i) => ({
          handle: `case-${String(i)}`,
          label: describeCase(c),
          target: c.next,
        })),
        { handle: 'otherwise', label: 'otherwise', target: step.otherwise },
      ];
    case 'approval':
      return [
        { handle: 'approved', label: 'approved', target: step.approved },
        { handle: 'rejected', label: 'rejected', target: step.rejected },
      ];
  }
}

/** Points one outlet of a step somewhere else (or nowhere). Returns a new step. */
export function setOutlet(step: Step, handle: string, target: string | null): Step {
  switch (step.type) {
    case 'action':
      return handle === 'next' || (handle === 'onError' && step.onError !== undefined)
        ? { ...step, [handle]: target }
        : step;
    case 'wait':
    case 'wait_until':
      return handle === 'next' ? { ...step, next: target } : step;
    case 'condition':
      return handle === 'yes' || handle === 'no' ? { ...step, [handle]: target } : step;
    case 'wait_for_event':
      return handle === 'happened' || handle === 'timeout' ? { ...step, [handle]: target } : step;
    case 'approval':
      return handle === 'approved' || handle === 'rejected' ? { ...step, [handle]: target } : step;
    case 'branch': {
      if (handle === 'otherwise') return { ...step, otherwise: target };
      const i = /^case-(\d+)$/.exec(handle)?.[1];
      if (i === undefined || step.cases[Number(i)] === undefined) return step;
      return {
        ...step,
        cases: step.cases.map((c, n) => (n === Number(i) ? { ...c, next: target } : c)),
      };
    }
    case 'split': {
      const i = /^branch-(\d+)$/.exec(handle)?.[1];
      if (i === undefined || step.branches[Number(i)] === undefined) return step;
      return {
        ...step,
        branches: step.branches.map((b, n) => (n === Number(i) ? { ...b, next: target } : b)),
      };
    }
  }
}

export interface CanvasNode {
  id: string;
  position: Position;
  /** The trigger box, or a step. */
  step: Step | null;
}
export interface CanvasEdge {
  id: string;
  source: string;
  sourceHandle: string;
  target: string;
  label: string;
}

const GAP_X = 260;
const GAP_Y = 150;

/** Where each step goes when it has no saved place: in rows by distance from the start. */
export function layout(def: Definition): Map<string, Position> {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const queue: [string, number][] = [[def.entry, 1]];
  while (queue.length > 0) {
    const [id, d] = queue.shift() ?? ['', 0];
    const step = byId.get(id);
    if (step === undefined || depth.has(id)) continue;
    depth.set(id, d);
    for (const o of outlets(step)) if (o.target !== null) queue.push([o.target, d + 1]);
  }
  let loose = Math.max(0, ...depth.values()) + 1;
  for (const n of def.nodes) if (!depth.has(n.id)) depth.set(n.id, loose++);
  const perRow = new Map<number, number>();
  const out = new Map<string, Position>([[START, { x: 0, y: 0 }]]);
  for (const n of def.nodes) {
    const d = depth.get(n.id) ?? 1;
    const col = perRow.get(d) ?? 0;
    perRow.set(d, col + 1);
    out.set(n.id, n.ui ?? { x: col * GAP_X, y: d * GAP_Y });
  }
  return out;
}

/** The boxes and arrows to draw for a workflow. */
export function toCanvas(
  def: Definition,
  startAt?: Position,
): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const places = layout(def);
  const nodes: CanvasNode[] = [
    { id: START, position: startAt ?? places.get(START) ?? { x: 0, y: 0 }, step: null },
    ...def.nodes.map((s) => ({ id: s.id, position: places.get(s.id) ?? { x: 0, y: 0 }, step: s })),
  ];
  const ids = new Set(def.nodes.map((n) => n.id));
  const edges: CanvasEdge[] = [];
  if (ids.has(def.entry)) {
    edges.push({
      id: `${START}:next`,
      source: START,
      sourceHandle: 'next',
      target: def.entry,
      label: '',
    });
  }
  for (const s of def.nodes) {
    for (const o of outlets(s)) {
      if (o.target !== null && ids.has(o.target)) {
        edges.push({
          id: `${s.id}:${o.handle}`,
          source: s.id,
          sourceHandle: o.handle,
          target: o.target,
          label: o.handle === 'next' ? '' : o.label,
        });
      }
    }
  }
  return { nodes, edges };
}

function mapStep(def: Definition, id: string, change: (s: Step) => Step): Definition {
  return { ...def, nodes: def.nodes.map((n) => (n.id === id ? change(n) : n)) };
}

/** Draws an arrow: from the start box sets the entry step; from a step sets that path. */
export function connect(
  def: Definition,
  source: string,
  handle: string,
  target: string,
): Definition {
  if (target === START || source === target) return def;
  if (source === START) return { ...def, entry: target };
  return mapStep(def, source, (s) => setOutlet(s, handle, target));
}

/** Removes an arrow. */
export function disconnect(def: Definition, source: string, handle: string): Definition {
  if (source === START) return def;
  return mapStep(def, source, (s) => setOutlet(s, handle, null));
}

/** A step id not used yet, like "step-3". */
export function freshId(def: Definition, prefix = 'step'): string {
  const taken = new Set(def.nodes.map((n) => n.id));
  for (let i = def.nodes.length + 1; ; i++) {
    const id = `${prefix}-${String(i)}`;
    if (!taken.has(id)) return id;
  }
}

/** A new step of a kind, with sensible settings to start from. */
export function newStep<T extends StepType>(
  type: T,
  id: string,
  ui: Position,
  action?: string,
): Extract<Step, { type: T }> {
  return makeStep(type, id, ui, action) as Extract<Step, { type: T }>;
}

function makeStep(type: StepType, id: string, ui: Position, action?: string): Step {
  switch (type) {
    case 'action':
      return { id, type, action: action ?? 'create_task', params: {}, next: null, ui };
    case 'wait':
      return { id, type, duration: { days: 1 }, next: null, ui };
    case 'wait_until':
      return { id, type, date: '', at: '09:00', ifPassed: 'continue', next: null, ui };
    case 'condition':
      return {
        id,
        type,
        filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
        yes: null,
        no: null,
        ui,
      };
    case 'wait_for_event':
      return {
        id,
        type,
        eventType: 'email.opened',
        within: { days: 3 },
        happened: null,
        timeout: null,
        ui,
      };
    case 'split':
      return {
        id,
        type,
        branches: [
          { label: 'A', weight: 50, next: null },
          { label: 'B', weight: 50, next: null },
        ],
        ui,
      };
    case 'branch':
      return {
        id,
        type,
        value: '',
        cases: [{ op: 'equals', compare: '', next: null }],
        otherwise: null,
        ui,
      };
    case 'approval':
      return { id, type, question: 'Go ahead?', approved: null, rejected: null, ui };
  }
}

/** Adds a step. The first step of an empty workflow becomes its entry. */
export function addStep(def: Definition, step: Step): Definition {
  const first = def.nodes.length === 0 || !def.nodes.some((n) => n.id === def.entry);
  return { ...def, nodes: [...def.nodes, step], ...(first ? { entry: step.id } : {}) };
}

/** Removes a step and every arrow into it. */
export function removeStep(def: Definition, id: string): Definition {
  const nodes = def.nodes
    .filter((n) => n.id !== id)
    .map((n) =>
      outlets(n).reduce<Step>((s, o) => (o.target === id ? setOutlet(s, o.handle, null) : s), n),
    );
  const groups = (def.groups ?? [])
    .map((g) => ({ ...g, steps: g.steps.filter((s) => s !== id) }))
    .filter((g) => g.steps.length > 0);
  return {
    ...def,
    nodes,
    entry: def.entry === id ? (nodes[0]?.id ?? '') : def.entry,
    ...(def.groups === undefined ? {} : { groups }),
  };
}

/** Remembers where a step was dropped. */
export function moveStep(def: Definition, id: string, ui: Position): Definition {
  const rounded = { x: Math.round(ui.x), y: Math.round(ui.y) };
  return mapStep(def, id, (s) => ({ ...s, ui: rounded }));
}

/** Changes the notes; an empty list is left out. */
export function setNotes(def: Definition, notes: Note[]): Definition {
  const { notes: _old, ...rest } = def;
  return notes.length === 0 ? rest : { ...rest, notes };
}
export function setGroups(def: Definition, groups: Group[]): Definition {
  const { groups: _old, ...rest } = def;
  return groups.length === 0 ? rest : { ...rest, groups };
}

/** Moves every step of a group by the same distance. */
export function moveGroup(def: Definition, id: string, by: Position): Definition {
  const steps = def.groups?.find((g) => g.id === id)?.steps ?? [];
  const places = layout(def);
  return steps.reduce((d, s) => {
    const at = places.get(s);
    return at === undefined ? d : moveStep(d, s, { x: at.x + by.x, y: at.y + by.y });
  }, def);
}

/** The frame around a group's steps, a little wider than the boxes in it. */
export function groupFrame(
  def: Definition,
  group: Group,
): { x: number; y: number; width: number; height: number } | null {
  const places = layout(def);
  const at = group.steps.flatMap((s) => places.get(s) ?? []);
  if (at.length === 0) return null;
  const x = Math.min(...at.map((p) => p.x)) - 20;
  const y = Math.min(...at.map((p) => p.y)) - 16;
  return {
    x,
    y,
    width: Math.max(...at.map((p) => p.x)) + 240 - x,
    height: Math.max(...at.map((p) => p.y)) + 146 - y,
  };
}

/** Replaces a step's settings (its id and paths stay). */
export function updateStep(def: Definition, id: string, change: Partial<Step>): Definition {
  return mapStep(def, id, (s) => ({ ...s, ...change, id: s.id, type: s.type }) as Step);
}

export function emptyDefinition(): Definition {
  return { trigger: { type: 'manual' }, entry: '', nodes: [] };
}

export function durationText(d: Duration | undefined): string {
  if (d === undefined) return '';
  const parts: string[] = [];
  if (d.days !== undefined && d.days > 0)
    parts.push(`${String(d.days)} day${d.days === 1 ? '' : 's'}`);
  if (d.hours !== undefined && d.hours > 0)
    parts.push(`${String(d.hours)} hour${d.hours === 1 ? '' : 's'}`);
  if (d.minutes !== undefined && d.minutes > 0) {
    parts.push(`${String(d.minutes)} minute${d.minutes === 1 ? '' : 's'}`);
  }
  return parts.join(' ') || '0 minutes';
}

/** "3 days before ", "1 day after " or nothing. */
function dayOffset(days: number): string {
  if (days === 0) return '';
  return `${durationText({ days: Math.abs(days) })} ${days < 0 ? 'before' : 'after'} `;
}

/** One line about a step, for its box on the canvas. */
export function describeStep(step: Step, actionLabels: Record<string, string> = {}): string {
  if (step.label !== undefined && step.label !== '') return step.label;
  switch (step.type) {
    case 'action': {
      const name = actionLabels[step.action] ?? step.action.replaceAll('_', ' ');
      const title = step.params?.title ?? step.params?.subject ?? step.params?.name;
      return typeof title === 'string' && title !== '' ? `${name}: ${title}` : name;
    }
    case 'wait':
      return `Wait ${durationText(step.duration)}`;
    case 'wait_until': {
      const what =
        step.field === undefined ? step.date : `their ${step.field.slice(7).replaceAll('_', ' ')}`;
      return `Wait until ${dayOffset(step.offsetDays ?? 0)}${what === undefined || what === '' ? '…' : what}`;
    }
    case 'condition':
      return 'If / otherwise';
    case 'wait_for_event':
      return `Wait up to ${durationText(step.within)} for ${step.eventType}`;
    case 'split':
      return `A/B split (${step.branches.map((b) => `${String(b.weight)}%`).join(' / ')})`;
    case 'branch':
      return `Choose a path by ${step.value === '' ? '…' : step.value}`;
    case 'approval':
      return `Ask: ${step.question}`;
  }
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function describeTrigger(t: Trigger): string {
  if (t.type === 'manual') return 'Started by hand';
  if (t.type === 'event') {
    const often = t.atLeast;
    const count =
      often === undefined
        ? ''
        : ` ${String(often.times)} times in ${durationText({ days: often.withinDays })}`;
    const rules = (t.rules ?? []).map((r) => `${r.field} ${describeCase({ ...r, next: null })}`);
    return `When ${t.eventType} happens${count}${rules.length === 0 ? '' : `, if ${rules.join(' and ')}`}`;
  }
  if (t.type === 'feed') return 'When a feed has a new item, for a list';
  const at = t.at ?? '09:00';
  if (t.type === 'date') {
    const n = t.daysBefore ?? 0;
    const days = (k: number) => `${String(k)} day${k === 1 ? '' : 's'}`;
    const side = n === 0 ? 'On' : n > 0 ? `${days(n)} before` : `${days(-n)} after`;
    const field = t.field === '' ? 'a date' : t.field.slice(7).replaceAll('_', ' ');
    return `${side} each person's ${field} at ${at}${t.yearly === true ? ', every year' : ''}`;
  }
  if (t.every === 'hour') return `Every hour at ${at.slice(3)} past, for a list`;
  if (t.every === 'day') return `Every day at ${at}, for a list`;
  if (t.every === 'week') return `Every ${DAYS[t.weekday ?? 1] ?? 'Monday'} at ${at}, for a list`;
  return `Day ${String(t.dayOfMonth ?? 1)} of each month at ${at}, for a list`;
}

/** Problems the person can fix before saving (SAM checks everything else on save). */
export function problems(def: Definition): string[] {
  const out: string[] = [];
  if (def.nodes.length === 0) out.push('Add at least one step.');
  else if (!def.nodes.some((n) => n.id === def.entry)) {
    out.push('Connect the start box to the first step.');
  }
  const reached = new Set<string>();
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const stack = [def.entry];
  while (stack.length > 0) {
    const id = stack.pop() ?? '';
    const s = byId.get(id);
    if (s === undefined || reached.has(id)) continue;
    reached.add(id);
    for (const o of outlets(s)) if (o.target !== null) stack.push(o.target);
  }
  for (const n of def.nodes) {
    if (!reached.has(n.id) && def.nodes.some((m) => m.id === def.entry)) {
      out.push(`“${describeStep(n)}” is not connected to anything before it.`);
    }
  }
  for (const n of def.nodes) {
    if (n.type === 'wait_until' && (n.field ?? n.date ?? '') === '') {
      out.push(`Choose the date for “${describeStep(n)}”.`);
    }
    if (n.type === 'action' && n.action === 'for_each' && typeof n.params?.action !== 'string') {
      out.push('Choose what “Repeat for each item” should do.');
    }
  }
  if ((def.notes ?? []).some((n) => n.text.trim() === ''))
    out.push('Write something in the empty note.');
  if ((def.groups ?? []).some((g) => g.name.trim() === '')) out.push('Give the group a name.');
  if (def.trigger.type === 'event' && def.trigger.eventType.trim() === '') {
    out.push('Choose what starts the automation.');
  }
  if (
    def.trigger.type === 'event' &&
    (def.trigger.rules ?? []).some(
      (r) => r.op !== 'is_empty' && r.op !== 'not_empty' && (r.compare ?? '').trim() === '',
    )
  ) {
    out.push('Fill in what the “Only when” detail should be.');
  }
  if (def.trigger.type === 'schedule' && def.trigger.segmentId === '') {
    out.push('Choose the list the schedule runs for.');
  }
  if (def.trigger.type === 'feed' && def.trigger.url.trim() === '') {
    out.push('Fill in the address of the feed.');
  }
  if (def.trigger.type === 'feed' && def.trigger.segmentId === '') {
    out.push('Choose the list each new item starts.');
  }
  if (def.trigger.type === 'date' && def.trigger.field === '') {
    out.push('Choose the date field the automation goes by.');
  }
  return out;
}

/** One line of a run's log, as the "runWorkflow" and "enrollment" ops return it. */
export interface RunLogStep {
  nodeId: string | null;
  outcome: string;
  detail: Record<string, unknown>;
}
export type RunMark = 'ok' | 'wait' | 'bad';

const WAITING = new Set(['waiting', 'listening', 'awaiting_approval', 'postponed', 'retrying']);
const FAILED = new Set(['failed', 'failed_path']);

/** How each step went in a run, for marking its box on the canvas (the last word wins). */
export function runMarks(steps: RunLogStep[]): Map<string, RunMark> {
  const out = new Map<string, RunMark>();
  for (const s of steps) {
    if (s.nodeId === null || s.outcome === 'enrolled') continue;
    out.set(s.nodeId, FAILED.has(s.outcome) ? 'bad' : WAITING.has(s.outcome) ? 'wait' : 'ok');
  }
  return out;
}

/** One sentence on where a run got to, e.g. after the "Run" button. */
export function runSummary(
  status: string,
  steps: RunLogStep[],
  def: Definition,
  actionLabels: Record<string, string> = {},
): string {
  const last = steps.at(-1);
  const node = def.nodes.find((n) => n.id === last?.nodeId);
  const where = node === undefined ? '' : `“${describeStep(node, actionLabels)}”`;
  if (status === 'completed') return 'Finished: every step ran.';
  if (status === 'failed') {
    const why = last?.detail.error ?? last?.detail.reason;
    return `Stopped at ${where || 'a step'}${typeof why === 'string' ? `: ${why}` : '.'}`;
  }
  if (status === 'exited') return 'Stopped early: they met the stop rule.';
  return `Now waiting at ${where || 'a step'}. SAM carries on from there by itself.`;
}

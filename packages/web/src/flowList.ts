import {
  connect,
  outlets,
  removeStep,
  addStep,
  START,
  type Definition,
  type Step,
} from './flow.js';

/**
 * An automation as a list, for a phone or a keyboard, where drawing arrows is hard. The order
 * is the order it runs in; the paths of a choice are listed under it.
 */
export interface ListedStep {
  step: Step;
  /** How many choices it is under. */
  depth: number;
  /** The path it starts, "yes" or "if it fails"; empty in a straight line. */
  path: string;
  /** Not joined to anything yet. */
  loose: boolean;
  /** Can trade places with the step above or below. */
  up: boolean;
  down: boolean;
}

const nextOf = (s: Step | undefined): string | null | undefined =>
  s === undefined ? undefined : outlets(s).find((o) => o.handle === 'next')?.target;

const arrowsInto = (def: Definition, id: string) => [
  ...(def.entry === id ? [{ source: START, handle: 'next' }] : []),
  ...def.nodes.flatMap((n) =>
    outlets(n)
      .filter((o) => o.target === id)
      .map((o) => ({ source: n.id, handle: o.handle })),
  ),
];

/** The step after this one, when the two are in a straight line and can trade places. */
function follower(def: Definition, id: string): Step | undefined {
  const after = nextOf(def.nodes.find((n) => n.id === id));
  const step = def.nodes.find((n) => n.id === after);
  if (step === undefined || step.id === id || nextOf(step) === undefined) return undefined;
  // In a loop the one after it is the one before it too, and there is no order to change.
  if (nextOf(step) === id) return undefined;
  return arrowsInto(def, step.id).length === 1 ? step : undefined;
}

export function stepList(def: Definition): ListedStep[] {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: ListedStep[] = [];
  const walk = (from: string | null, depth: number, path: string, loose: boolean) => {
    let id = from;
    let name = path;
    while (id !== null && !seen.has(id)) {
      const step = byId.get(id);
      if (step === undefined) return;
      seen.add(id);
      const above = arrowsInto(def, id);
      const only = above.length === 1 ? above[0]?.source : undefined;
      out.push({
        ...{ step, depth, path: name, loose },
        up: only !== undefined && follower(def, only)?.id === id,
        down: follower(def, id) !== undefined,
      });
      name = '';
      const paths = outlets(step).filter((o) => o.handle !== 'next');
      for (const o of paths) walk(o.target, depth + 1, o.label, loose);
      id = nextOf(step) ?? null;
    }
  };
  walk(def.entry, 0, '', false);
  for (const n of def.nodes) if (!seen.has(n.id)) walk(n.id, 0, '', true);
  return out;
}

/** Lets a step trade places with the one after it. Their places on the drawing change too. */
export function swapWithNext(def: Definition, id: string): Definition {
  const a = def.nodes.find((n) => n.id === id);
  const b = follower(def, id);
  if (a === undefined || b === undefined) return def;
  const after = nextOf(b) ?? null;
  let next = def;
  for (const { source, handle } of arrowsInto(def, id)) next = connect(next, source, handle, b.id);
  const place = (s: Step, ui: Step['ui'], target: string | null): Step =>
    ({ ...s, ...(ui === undefined ? {} : { ui }), next: target }) as Step;
  const now = (wanted: string) => next.nodes.find((n) => n.id === wanted) ?? a;
  const moved = { [a.id]: place(now(a.id), b.ui, after), [b.id]: place(now(b.id), a.ui, a.id) };
  return { ...next, nodes: next.nodes.map((n) => moved[n.id] ?? n) };
}

export function moveUp(def: Definition, id: string): Definition {
  const [above] = arrowsInto(def, id);
  return above === undefined ? def : swapWithNext(def, above.source);
}

/** Puts a new step right after another, before whatever came next. */
export function insertAfter(def: Definition, id: string, step: Step): Definition {
  const after = nextOf(def.nodes.find((n) => n.id === id));
  if (after === undefined) return def;
  const added = connect(addStep(def, step), id, 'next', step.id);
  const [free] = outlets(step);
  return after === null || free === undefined ? added : connect(added, step.id, free.handle, after);
}

/** Removes a step and joins what came before it to what came after. */
export function takeOut(def: Definition, id: string): Definition {
  const after = nextOf(def.nodes.find((n) => n.id === id)) ?? null;
  const above = arrowsInto(def, id);
  let next = removeStep(def, id);
  if (after === null || after === id) return next;
  for (const { source, handle } of above) next = connect(next, source, handle, after);
  return next;
}

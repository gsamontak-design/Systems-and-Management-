import type { Node, NodeProps } from '@xyflow/react';
import {
  groupFrame,
  layout,
  setGroups,
  setNotes,
  type Definition,
  type Group,
  type Note,
  type Step,
} from '../flow.js';
import { Field } from '../ui.js';

/** Notes and named frames on the canvas: for people reading it, they never run. */
export type NoteItem = Node<{ text: string }, 'note'>;
export type FrameItem = Node<{ name: string }, 'frame'>;
type Item = NoteItem | FrameItem;

function NoteBox({ data, selected }: NodeProps<NoteItem>) {
  return (
    <div className={`flow-note ${selected ? 'selected' : ''}`}>{data.text || 'Empty note'}</div>
  );
}
function FrameBox({ data, selected }: NodeProps<FrameItem>) {
  return (
    <div className={`flow-frame ${selected ? 'selected' : ''}`}>
      <span>{data.name}</span>
    </div>
  );
}
export const NOTE_TYPES = { note: NoteBox, frame: FrameBox };

/** Step ids have no ":", so these can never be mistaken for a step. */
export const noteKey = (id: string): string => `note:${id}`;
const frameKey = (id: string): string => `frame:${id}`;
export const noteOf = (key: string | null, def: Definition): Note | undefined =>
  key === null ? undefined : def.notes?.find((n) => noteKey(n.id) === key);
export const groupOf = (key: string | null, def: Definition): Group | undefined =>
  key === null ? undefined : def.groups?.find((g) => frameKey(g.id) === key);

/** The notes and frames to draw, frames behind the steps. */
export function noteItems(
  def: Definition,
  prev: { id: string; selected?: boolean; measured?: Node['measured'] }[],
): Item[] {
  const old = new Map(prev.map((n) => [n.id, n]));
  const keep = (id: string) => ({
    ...(old.get(id)?.selected === true ? { selected: true } : {}),
    ...(old.get(id)?.measured === undefined ? {} : { measured: old.get(id)?.measured ?? {} }),
  });
  return [
    ...(def.groups ?? []).flatMap((g): Item[] => {
      const f = groupFrame(def, g);
      return f === null
        ? []
        : [
            {
              id: frameKey(g.id),
              type: 'frame',
              position: { x: f.x, y: f.y },
              style: { width: f.width, height: f.height },
              // Far enough back to stay behind the steps while it is selected.
              zIndex: -2000,
              connectable: false,
              data: { name: g.name },
              ...keep(frameKey(g.id)),
            },
          ];
    }),
    ...(def.notes ?? []).map((n): Item => ({
      id: noteKey(n.id),
      type: 'note',
      position: n.ui,
      connectable: false,
      data: { text: n.text },
      ...keep(noteKey(n.id)),
    })),
  ];
}

const freeId = (list: { id: string }[], start: string): string => {
  for (let i = 1; ; i++) {
    const id = `${start}-${String(i)}`;
    if (!list.some((x) => x.id === id)) return id;
  }
};

/** Adds a note to the right of the steps. Returns the canvas id to select. */
export function addNote(def: Definition): { def: Definition; key: string } {
  const list = def.notes ?? [];
  const id = freeId(list, 'note');
  const places = [...layout(def).values()];
  const ui = {
    x: Math.round(Math.max(0, ...places.map((p) => p.x)) + 280),
    y: list.length * 130,
  };
  return { def: setNotes(def, [...list, { id, text: 'New note', ui }]), key: noteKey(id) };
}

/** Takes a note or a frame off the canvas; the steps in a frame stay. */
export function removeItem(def: Definition, key: string): Definition {
  return setGroups(
    setNotes(
      def,
      (def.notes ?? []).filter((n) => noteKey(n.id) !== key),
    ),
    (def.groups ?? []).filter((g) => frameKey(g.id) !== key),
  );
}

type Edit = (fn: (d: Definition) => Definition) => void;

/** The settings panel for a chosen note or group. */
export function ItemEditor({
  item,
  def,
  disabled,
  edit,
  onClose,
}: {
  item: string;
  def: Definition;
  disabled: boolean;
  edit: Edit;
  onClose: () => void;
}) {
  const note = noteOf(item, def);
  const group = groupOf(item, def);
  return (
    <>
      <div className="row between">
        <h3>{note === undefined ? 'Group' : 'Note'}</h3>
        <button type="button" className="link" onClick={onClose}>
          Done
        </button>
      </div>
      {note === undefined ? null : (
        <Field label="What the note says">
          <textarea
            rows={6}
            maxLength={1000}
            disabled={disabled}
            value={note.text}
            onChange={(e) => {
              edit((d) =>
                setNotes(
                  d,
                  (d.notes ?? []).map((n) =>
                    n.id === note.id ? { ...n, text: e.target.value } : n,
                  ),
                ),
              );
            }}
          />
        </Field>
      )}
      {group === undefined ? null : (
        <Field label="Name of the group">
          <input
            maxLength={60}
            disabled={disabled}
            value={group.name}
            onChange={(e) => {
              edit((d) =>
                setGroups(
                  d,
                  (d.groups ?? []).map((g) =>
                    g.id === group.id ? { ...g, name: e.target.value } : g,
                  ),
                ),
              );
            }}
          />
        </Field>
      )}
      <p className="muted small">
        {note === undefined
          ? 'Drag the frame to move its steps together. Taking the group away keeps the steps.'
          : 'Only for people reading this. It does nothing when the automation runs.'}
      </p>
      <button
        type="button"
        className="danger"
        disabled={disabled}
        onClick={() => {
          edit((d) => removeItem(d, item));
          onClose();
        }}
      >
        {note === undefined ? 'Take the group away' : 'Delete this note'}
      </button>
    </>
  );
}

/** Which frame a step sits in. */
export function StepGroup({
  step,
  def,
  disabled,
  edit,
}: {
  step: Step;
  def: Definition;
  disabled: boolean;
  edit: Edit;
}) {
  const groups = def.groups ?? [];
  const mine = groups.find((g) => g.steps.includes(step.id))?.id ?? '';
  return (
    <Field label="Group on the canvas">
      <select
        disabled={disabled}
        value={mine}
        onChange={(e) => {
          const to = e.target.value;
          edit((d) => {
            const without = (d.groups ?? []).map((g) => ({
              ...g,
              steps: g.steps.filter((s) => s !== step.id),
            }));
            const id = to === 'new' ? freeId(without, 'group') : to;
            const all =
              to === 'new'
                ? [
                    ...without,
                    { id, name: `Group ${String(without.length + 1)}`, steps: [step.id] },
                  ]
                : without.map((g) => (g.id === id ? { ...g, steps: [...g.steps, step.id] } : g));
            return setGroups(
              d,
              all.filter((g) => g.steps.length > 0),
            );
          });
        }}
      >
        <option value="">No group</option>
        {groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
        <option value="new">A new group…</option>
      </select>
    </Field>
  );
}

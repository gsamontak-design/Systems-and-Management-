import { ArrowDown, ArrowUp } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { describeStep, describeTrigger, type Definition, type StepType } from '../flow.js';
import { moveUp, stepList, swapWithNext } from '../flowList.js';

/** The steps of an automation from top to bottom: to read, open, reorder and add to. */
export function StepList({
  def,
  labels,
  editable,
  selected,
  onSelect,
  onChange,
  tools,
  onAdd,
}: {
  def: Definition;
  labels: Record<string, string>;
  editable: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onChange: (change: (d: Definition) => Definition) => void;
  tools: { type: StepType; action?: string; label: string }[];
  onAdd: (type: StepType, action?: string) => void;
}) {
  const steps = stepList(def);
  const open = steps.find((s) => s.step.id === selected);
  return (
    <section className="step-list" aria-label="Steps in order">
      <button
        type="button"
        className="step-line"
        aria-pressed={selected === null}
        onClick={() => {
          onSelect(null);
        }}
      >
        <strong>Starts</strong> {describeTrigger(def.trigger)}
      </button>
      <ol>
        {steps.map(({ step, depth, path, loose, up, down }) => {
          const name = describeStep(step, labels);
          return (
            <li key={step.id} style={{ marginInlineStart: `${String(Math.min(depth, 4))}rem` }}>
              {path === '' ? null : <span className="muted small">{path}:</span>}
              {loose ? <span className="muted small">Not joined to the rest yet:</span> : null}
              <div className="step-row">
                <button
                  type="button"
                  className="step-line"
                  aria-pressed={selected === step.id}
                  onClick={() => {
                    onSelect(step.id);
                  }}
                >
                  {name}
                </button>
                {editable && (up || down) ? (
                  <>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move up: ${name}`}
                      disabled={!up}
                      onClick={() => {
                        onChange((d) => moveUp(d, step.id));
                      }}
                    >
                      <ArrowUp aria-hidden="true" size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move down: ${name}`}
                      disabled={!down}
                      onClick={() => {
                        onChange((d) => swapWithNext(d, step.id));
                      }}
                    >
                      <ArrowDown aria-hidden="true" size={16} />
                    </button>
                  </>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {editable ? (
        <select
          aria-label="Add a step"
          value=""
          onChange={(e) => {
            const tool = tools[Number(e.target.value)];
            if (tool !== undefined) onAdd(tool.type, tool.action);
          }}
        >
          <option value="">
            {open === undefined
              ? 'Add a step at the end…'
              : `Add a step after “${describeStep(open.step, labels)}”…`}
          </option>
          {tools.map((t, i) => (
            <option key={`${t.type} ${t.action ?? ''}`} value={i}>
              {t.label}
            </option>
          ))}
        </select>
      ) : null}
    </section>
  );
}

/** Brings the settings of the step just opened into view; on a phone they are far below. */
export function useShowSettings(on: boolean, selected: string | null) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (on && selected !== null) ref.current?.scrollIntoView({ block: 'start' });
  }, [on, selected]);
  return ref;
}

import { useState } from 'react';
import { boxTime, call, day } from '../api.js';
import { SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Loading, useAction, useLoad } from '../ui.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

/** core's TimelineBar. */
interface Bar {
  id: string;
  kind: 'project' | 'task';
  name: string;
  startsOn: string | null;
  endsOn: string | null;
  done: boolean;
  waitsFor: string[];
}

const DAY = 86_400_000;
const num = (d: string) => Math.round(Date.parse(d) / DAY);
const text = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const span = (b: { startsOn: string | null; endsOn: string | null }) =>
  b.startsOn !== null && b.endsOn !== null
    ? `${day(b.startsOn)} to ${day(b.endsOn)}`
    : b.startsOn !== null
      ? `starts ${day(b.startsOn)}`
      : `due ${day(b.endsOn)}`;

/** Projects, or the tasks of one, as bars by date. */
export function TimelineCard({
  projectId,
  can,
  changed,
  version,
}: {
  projectId?: string;
  can: Can;
  changed: () => void;
  /** Changes when the dates may have changed elsewhere on the screen. */
  version?: unknown;
}) {
  const [open, setOpen] = useState(false);
  const data = useLoad<Bar[]>(
    open ? 'projectTimeline' : null,
    projectId === undefined ? {} : { projectId },
    [version],
  );
  return (
    <Card
      title="By date"
      actions={
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          {open ? 'Hide timeline' : 'Show timeline'}
        </button>
      }
    >
      {!open ? null : data.error !== null ? (
        <ErrorNote error={data.error} />
      ) : data.data === null ? (
        <Loading what="timeline" />
      ) : data.data.length === 0 ? (
        <Empty>No projects under way.</Empty>
      ) : (
        <Chart
          bars={data.data}
          can={can}
          saved={() => {
            data.reload();
            changed();
          }}
        />
      )}
    </Card>
  );
}

/**
 * Arrow keys move a bar and with Shift its end; Enter saves and Escape puts it back. A click
 * or tap opens its dates to type.
 * shortcut: no dragging, which fights with moving the chart sideways on a phone.
 */
function Chart({ bars, can, saved }: { bars: Bar[]; can: Can; saved: () => void }) {
  const [moved, setMoved] = useState<{ id: string; start: number; end: number } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const action = useAction();
  const today = num(boxTime(new Date()).slice(0, 10));
  const days = [
    today,
    ...bars.flatMap((b) => [b.startsOn, b.endsOn].flatMap((d) => (d === null ? [] : [num(d)]))),
    ...(moved === null ? [] : [moved.start, moved.end]),
  ];
  const from = Math.min(...days) - 2;
  const length = Math.max(...days) + 3 - from;
  const wide = length <= 45 ? 24 : length <= 150 ? 10 : 4;
  const x = (n: number) => (n - from) * wide;
  // Mondays, or the first of each month when there is much to show.
  const marks = Array.from({ length }, (_, i) => from + i).filter((n) =>
    wide > 5 ? new Date(n * DAY).getUTCDay() === 1 : text(n).endsWith('-01'),
  );
  const may = (b: Bar) => can(b.kind === 'project' ? 'updateProject' : 'setTaskDates');
  const save = async (b: Bar, dates: { startsOn: string | null; endsOn: string | null }) => {
    await (b.kind === 'project'
      ? call('updateProject', {
          id: b.id,
          patch: { startsOn: dates.startsOn, dueOn: dates.endsOn },
        })
      : call('setTaskDates', { id: b.id, dates }));
    setEditing(null);
    setMoved(null);
    saved();
  };
  const edited = bars.find((b) => b.id === editing);
  return (
    <>
      <div className="sideways gantt">
        <div style={{ width: `calc(var(--names) + ${String(length * wide)}px)` }}>
          <div className="gantt-row" aria-hidden="true">
            <span className="gantt-name" />
            <span className="gantt-track">
              {marks.map((n) => (
                <span key={n} className="gantt-mark" style={{ left: x(n) }}>
                  {new Date(n * DAY).toLocaleDateString(locale(), {
                    timeZone: 'UTC',
                    ...(wide > 5
                      ? { day: 'numeric', month: 'short' }
                      : { month: 'short', year: '2-digit' }),
                  })}
                </span>
              ))}
              <span className="gantt-today" style={{ left: x(today) }} />
            </span>
          </div>
          {bars.map((b) => {
            const known = b.startsOn ?? b.endsOn;
            const at =
              moved?.id === b.id
                ? moved
                : known === null
                  ? null
                  : { start: num(known), end: num(b.endsOn ?? known) };
            const now =
              moved?.id === b.id
                ? { startsOn: text(moved.start), endsOn: text(moved.end) }
                : { startsOn: b.startsOn, endsOn: b.endsOn };
            return (
              <div key={b.id} className="gantt-row">
                <span className="gantt-name">
                  {b.kind === 'project' ? <a href={`#/projects/${b.id}`}>{b.name}</a> : b.name}
                </span>
                <span className="gantt-track">
                  <span className="gantt-today" style={{ left: x(today) }} />
                  {at === null ? (
                    <button
                      type="button"
                      className="link gantt-none"
                      style={{ left: x(today) + 6 }}
                      disabled={!may(b)}
                      aria-label={`${b.name}: no dates yet`}
                      onClick={() => {
                        setEditing(b.id);
                      }}
                    >
                      No dates yet
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`gantt-bar${b.kind === 'project' ? ' project' : ''}${b.done ? ' done' : ''}`}
                      style={{
                        left: x(at.start),
                        width: Math.max(12, (at.end - at.start + 1) * wide - 2),
                      }}
                      disabled={!may(b) || action.busy}
                      aria-label={`${b.name}: ${span(now)}${b.done ? ', done' : ''}`}
                      onClick={() => {
                        if (moved?.id === b.id) {
                          void action.run(() => save(b, now));
                        } else setEditing(b.id);
                      }}
                      onBlur={() => {
                        if (!action.busy) setMoved(null);
                      }}
                      onKeyDown={(e) => {
                        const by = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                        if (e.key === 'Escape') setMoved(null);
                        if (by === 0) return;
                        e.preventDefault();
                        setMoved({
                          id: b.id,
                          start: e.shiftKey ? at.start : at.start + by,
                          end: e.shiftKey ? Math.max(at.start, at.end + by) : at.end + by,
                        });
                      }}
                    />
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <p className="muted small" role="status">
        {moved === null
          ? 'Click a bar to change its dates. With the keyboard: arrows move it, Shift with arrows moves its end.'
          : `${span({ startsOn: text(moved.start), endsOn: text(moved.end) })}. Enter saves, Escape puts it back.`}
      </p>
      <ErrorNote error={action.error} />
      {edited === undefined ? null : (
        <fieldset className="filter-rules">
          <legend>{edited.name}</legend>
          {edited.waitsFor.length === 0 ? null : (
            <p>
              <Badge tone="warn">Waits for</Badge> {edited.waitsFor.join(', ')}
            </p>
          )}
          <SpecForm
            key={edited.id}
            specs={[
              { key: 'startsOn', label: 'Starts on', type: 'date' },
              { key: 'endsOn', label: 'Due on', type: 'date' },
            ]}
            initial={{ startsOn: edited.startsOn ?? '', endsOn: edited.endsOn ?? '' }}
            submit="Save dates"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={(v) => save(edited, { startsOn: null, endsOn: null, ...v })}
          />
        </fieldset>
      )}
    </>
  );
}

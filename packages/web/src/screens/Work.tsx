import { useState } from 'react';
import { WorkHoursCard } from './WorkHours.js';
import {
  boxTime,
  call,
  day,
  setZone,
  type Page,
  type Project,
  type Task,
  type User,
} from '../api.js';
import { ActionButton, opt, SpecField, SpecForm, type FieldSpec, type FormValues } from '../kit.js';
import { ownerName, useTeam, type Team } from '../owners.js';
import {
  Calculated,
  customInitial,
  customSpecs,
  recordPatch,
  type CustomField,
} from '../recordFields.js';
import { Badge, Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { saveRecord } from '../saveRecord.js';

type Can = (op: string) => boolean;
interface Choice {
  id: string;
  name: string;
}

// ---------------------------------------------------------------- Tasks

/** Things picked from a list, each with a button to take it off again. */
function Picked({
  label,
  choices,
  chosen,
  onChange,
}: {
  label: string;
  choices: Choice[];
  chosen: Choice[];
  onChange: (ids: string[]) => void;
}) {
  const ids = chosen.map((c) => c.id);
  return (
    <span className="row">
      {chosen.map((c) => (
        <span key={c.id} className="badge badge-plain">
          {c.name}{' '}
          <button
            type="button"
            className="link"
            aria-label={`${label}: take off ${c.name}`}
            onClick={() => {
              onChange(ids.filter((id) => id !== c.id));
            }}
          >
            ✕
          </button>
        </span>
      ))}
      <select
        aria-label={label}
        value=""
        onChange={(e) => {
          onChange([...ids, e.target.value]);
        }}
      >
        <option value="">{label}…</option>
        {choices
          .filter((c) => !ids.includes(c.id))
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
      </select>
    </span>
  );
}

/** What there is to know about a task in a list, and a button that opens the rest of it. */
export function TaskMore({
  task: t,
  team,
  can,
  saved,
}: {
  task: Task;
  team: Team;
  can: Can;
  saved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const waiting = t.waitsFor.filter((w) => !w.done);
  return (
    <>
      <span className="row">
        {t.type === null ? null : <Badge>{t.type}</Badge>}
        {t.parentTitle === null ? null : (
          <span className="muted small">step of {t.parentTitle}</span>
        )}
        {t.steps.total === 0 ? null : (
          <Badge>
            {t.steps.done} of {t.steps.total} steps
          </Badge>
        )}
        {t.status === 'done' || waiting.length === 0 ? null : (
          <Badge tone="warn">waits for {waiting.map((w) => w.title).join(', ')}</Badge>
        )}
        {t.ownerId === null ? null : (
          <span className="muted small">{ownerName(team, t.ownerId)}</span>
        )}
        <button
          type="button"
          className="link"
          aria-label={`Details of ${t.title}`}
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          Details
        </button>
      </span>
      {open ? (
        <div className="task-details">
          {can('updateTask') ? (
            <TaskForm
              task={t}
              team={team}
              saved={() => {
                setOpen(false);
                saved();
              }}
              cancel={() => {
                setOpen(false);
              }}
            />
          ) : (
            <p className="pre">{t.details ?? 'No more details.'}</p>
          )}
          <TaskSteps task={t} can={can} saved={saved} />
        </div>
      ) : null}
    </>
  );
}

function TaskForm({
  task: t,
  team,
  saved,
  cancel,
}: {
  task: Task;
  team: Team;
  saved: () => void;
  cancel: () => void;
}) {
  const types = useLoad<string[]>('taskTypes');
  const fields = useLoad<CustomField[]>('customFields', { objectType: 'task' });
  if (types.data === null || fields.data === null) {
    const error = types.error ?? fields.error;
    return error === null ? <Loading what="task" /> : <ErrorNote error={error} />;
  }
  // What it has now stays a choice, even when it was taken off the list since.
  const kinds = [...new Set([...types.data, ...(t.type === null ? [] : [t.type])])];
  const people = [...team.members];
  if (t.ownerId !== null && !people.some((m) => m.id === t.ownerId)) {
    people.push({ id: t.ownerId, name: ownerName(team, t.ownerId) });
  }
  const specs: FieldSpec[] = [
    { key: 'title', label: 'What needs doing', required: true, wide: true },
    { key: 'type', label: 'Kind of task', type: 'select', options: opt(kinds) },
    {
      key: 'ownerId',
      label: 'Who does it',
      type: 'select',
      options: people.map((m) => ({ value: m.id, label: m.name })),
    },
    {
      key: 'priority',
      label: 'How important',
      type: 'select',
      required: true,
      options: opt(['low', 'normal', 'high']),
    },
    { key: 'dueAt', label: 'To be done by', type: 'datetime' },
    { key: 'remindAt', label: 'Remind them at', type: 'datetime' },
    {
      key: 'repeat',
      label: 'Comes back',
      type: 'select',
      options: opt(['day', 'week', 'month'], (v) => `every ${v}`),
    },
    ...customSpecs(fields.data),
    { key: 'details', label: 'More about it', type: 'textarea' },
  ];
  return (
    <SpecForm
      specs={specs}
      initial={{
        title: t.title,
        type: t.type ?? '',
        ownerId: t.ownerId ?? '',
        priority: t.priority,
        dueAt: boxTime(t.dueAt),
        remindAt: boxTime(t.remindAt),
        repeat: t.repeat ?? '',
        details: t.details ?? '',
        ...customInitial(fields.data, t.custom),
      }}
      submit="Save task"
      onCancel={cancel}
      onSubmit={async (values) => {
        await saveRecord('updateTask', t.id, recordPatch(specs, values), t);
        saved();
      }}
    >
      <Calculated fields={fields.data} custom={t.custom} />
    </SpecForm>
  );
}

/** The steps of a task, and the tasks it waits for. Both are saved as they are changed. */
function TaskSteps({ task: t, can, saved }: { task: Task; can: Can; saved: () => void }) {
  const steps = useLoad<Page<Task>>(
    t.parentId === null ? 'tasks' : null,
    { parentId: t.id, limit: 200 },
    [t],
  );
  const open = useLoad<Page<Task>>(can('updateTask') ? 'tasks' : null, {
    status: 'open',
    limit: 500,
  });
  const [title, setTitle] = useState('');
  const { busy, error, run } = useAction();
  const change = (work: () => Promise<unknown>) => {
    void run(work).then((ok) => {
      if (!ok) return;
      setTitle('');
      saved();
    });
  };
  return (
    <>
      {t.parentId !== null ? null : (
        <div role="group" aria-label={`Steps of ${t.title}`}>
          <h3>Steps</h3>
          <ErrorNote error={steps.error} />
          <ul className="list">
            {steps.data?.items.map((s) => (
              <li key={s.id}>
                <label className="row">
                  <input
                    type="checkbox"
                    aria-label={`Step done: ${s.title}`}
                    checked={s.status === 'done'}
                    disabled={busy || !can('setTaskDone')}
                    onChange={() => {
                      change(() => call('setTaskDone', { id: s.id, done: s.status !== 'done' }));
                    }}
                  />
                  <span className={s.status === 'done' ? 'struck' : ''}>{s.title}</span>
                </label>
              </li>
            ))}
          </ul>
          {can('createTask') && t.status === 'open' ? (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                change(() => call('createTask', { task: { title, parentId: t.id } }));
              }}
            >
              <input
                aria-label={`New step of ${t.title}`}
                placeholder="Add a step"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                }}
              />
              <button type="submit" disabled={busy || title.trim() === ''}>
                Add step
              </button>
            </form>
          ) : null}
        </div>
      )}
      {can('updateTask') ? (
        <>
          <h3>Can start when these are done</h3>
          <Picked
            label="Wait for a task"
            choices={(open.data?.items ?? [])
              .filter((x) => x.id !== t.id && x.parentId !== t.id)
              .map((x) => ({ id: x.id, name: x.title }))}
            chosen={t.waitsFor.map((w) => ({ id: w.id, name: w.title }))}
            onChange={(waitsFor) => {
              change(() => call('updateTask', { id: t.id, patch: { waitsFor } }));
            }}
          />
        </>
      ) : null}
      <ErrorNote error={error} />
    </>
  );
}

/** The team's own kinds of task. */
export function TaskTypes({ saved }: { saved: () => void }) {
  const types = useLoad<string[]>('taskTypes');
  return (
    <details>
      <summary>Change the kinds of task</summary>
      <Card>
        {types.data === null ? (
          <ErrorNote error={types.error} />
        ) : (
          <SpecForm
            specs={[
              {
                key: 'types',
                label: 'Kinds of task, with a comma between them',
                wide: true,
                placeholder: 'Visit, Sample, Paperwork',
              },
            ]}
            initial={{ types: types.data.join(', ') }}
            submit="Save kinds"
            onSubmit={async (v) => {
              const list = (typeof v.types === 'string' ? v.types : '').split(',');
              await call('saveTaskTypes', {
                types: list.map((x) => x.trim()).filter((x) => x !== ''),
              });
              saved();
            }}
          />
        )}
        <p className="muted small">
          Tasks that already have a kind keep it. Extra details for tasks, such as a room or a
          reference, are made under <a href="#/fields">Fields</a>.
        </p>
      </Card>
    </details>
  );
}

// ---------------------------------------------------------------- Project templates

interface TemplateTask {
  title: string;
  details: string | null;
  priority: string;
  type: string | null;
  afterDays: number | null;
  stepOf: number | null;
  waitsFor: number[];
}
export interface ProjectTemplate {
  id: string;
  name: string;
  tasks: TemplateTask[];
}

/** A line of the editor. Lines point at each other by key, so that one can be taken out. */
interface Line extends Omit<TemplateTask, 'stepOf' | 'waitsFor'> {
  key: string;
  stepOf: string | null;
  waitsFor: string[];
}
const emptyLine = (key: number): Line => ({
  key: `n${String(key)}`,
  title: '',
  details: null,
  priority: 'normal',
  type: null,
  afterDays: null,
  stepOf: null,
  waitsFor: [],
});
const toLines = (tasks: TemplateTask[]): Line[] =>
  tasks.map((t, i) => ({
    ...t,
    key: String(i),
    stepOf: t.stepOf === null ? null : String(t.stepOf),
    waitsFor: t.waitsFor.map(String),
  }));
const fromLines = (lines: Line[]): TemplateTask[] => {
  const place = new Map(lines.map((l, i) => [l.key, i]));
  return lines.map(({ key: _key, stepOf, waitsFor, ...t }) => ({
    ...t,
    stepOf: place.get(stepOf ?? '') ?? null,
    waitsFor: waitsFor.flatMap((w) => place.get(w) ?? []),
  }));
};

/** The lists of tasks that projects can start from. */
export function TemplatesCard({
  templates,
  can,
  saved,
}: {
  templates: ProjectTemplate[];
  can: Can;
  saved: () => void;
}) {
  const [editing, setEditing] = useState<ProjectTemplate | 'new' | null>(null);
  return (
    <Card
      title="Project templates"
      actions={
        can('saveProjectTemplate') ? (
          <button
            type="button"
            onClick={() => {
              setEditing('new');
            }}
          >
            New template
          </button>
        ) : undefined
      }
    >
      {templates.length === 0 && editing === null ? (
        <Empty>
          A template keeps the tasks you do for every job of a kind. Dates count from the day the
          project starts.
        </Empty>
      ) : null}
      <ul className="list">
        {templates.map((t) => (
          <li key={t.id} className="row between">
            <span>
              {t.name}{' '}
              <span className="muted small">
                {t.tasks.length} {t.tasks.length === 1 ? 'task' : 'tasks'}
              </span>
            </span>
            <span className="row">
              {can('saveProjectTemplate') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Change template ${t.name}`}
                  onClick={() => {
                    setEditing(t);
                  }}
                >
                  Change
                </button>
              ) : null}
              {can('deleteProjectTemplate') ? (
                <ActionButton
                  label={`Delete template ${t.name}`}
                  confirm={`Delete the template “${t.name}”? Projects made from it stay as they are.`}
                  run={() => call('deleteProjectTemplate', { id: t.id })}
                  done={saved}
                />
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {editing === null ? null : (
        <TemplateForm
          key={editing === 'new' ? 'new' : editing.id}
          template={editing === 'new' ? null : editing}
          close={() => {
            setEditing(null);
          }}
          saved={() => {
            setEditing(null);
            saved();
          }}
        />
      )}
    </Card>
  );
}

function TemplateForm({
  template,
  close,
  saved,
}: {
  template: ProjectTemplate | null;
  close: () => void;
  saved: () => void;
}) {
  const types = useLoad<string[]>('taskTypes');
  const [name, setName] = useState(template?.name ?? '');
  const [lines, setLines] = useState<Line[]>(
    template === null ? [emptyLine(0)] : toLines(template.tasks),
  );
  const [made, setMade] = useState(1);
  const { busy, error, run } = useAction();
  const change = (key: string, patch: Partial<Line>) => {
    setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };
  const hasSteps = (key: string) => lines.some((l) => l.stepOf === key);
  const named = (l: Line): Choice => ({
    id: l.key,
    name: l.title.trim() === '' ? `Task ${String(lines.indexOf(l) + 1)}` : l.title,
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('saveProjectTemplate', {
            template: { name, tasks: fromLines(lines) },
            ...(template === null ? {} : { id: template.id }),
          }),
        ).then((ok) => {
          if (ok) saved();
        });
      }}
    >
      <Field label="Template name">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      {lines.map((l, i) => {
        const n = String(i + 1);
        const others = lines.filter((x) => x.key !== l.key);
        return (
          <fieldset key={l.key} className="filter-rules template-task">
            <legend>Task {n}</legend>
            <div className="form-grid">
              <Field label="What needs doing">
                <input
                  required
                  aria-label={`Task ${n} title`}
                  value={l.title}
                  onChange={(e) => {
                    change(l.key, { title: e.target.value });
                  }}
                />
              </Field>
              <Field label="Days after the start">
                <input
                  type="number"
                  min="0"
                  placeholder="No date"
                  aria-label={`Task ${n} days after the start`}
                  value={l.afterDays ?? ''}
                  onChange={(e) => {
                    change(l.key, {
                      afterDays: e.target.value === '' ? null : Number(e.target.value),
                    });
                  }}
                />
              </Field>
              <Field label="Kind">
                <select
                  aria-label={`Task ${n} kind`}
                  value={l.type ?? ''}
                  onChange={(e) => {
                    change(l.key, { type: e.target.value === '' ? null : e.target.value });
                  }}
                >
                  <option value="">—</option>
                  {[...new Set([...(types.data ?? []), ...(l.type === null ? [] : [l.type])])].map(
                    (t) => (
                      <option key={t}>{t}</option>
                    ),
                  )}
                </select>
              </Field>
              {hasSteps(l.key) ? null : (
                <Field label="A step of">
                  <select
                    aria-label={`Task ${n} is a step of`}
                    value={l.stepOf ?? ''}
                    onChange={(e) => {
                      change(l.key, { stepOf: e.target.value === '' ? null : e.target.value });
                    }}
                  >
                    <option value="">Nothing: a task of its own</option>
                    {others
                      .filter((x) => x.stepOf === null)
                      .map((x) => (
                        <option key={x.key} value={x.key}>
                          {named(x).name}
                        </option>
                      ))}
                  </select>
                </Field>
              )}
            </div>
            <div className="row between">
              <Picked
                label={`Task ${n} waits for`}
                choices={others.map(named)}
                chosen={others.filter((x) => l.waitsFor.includes(x.key)).map(named)}
                onChange={(waitsFor) => {
                  change(l.key, { waitsFor });
                }}
              />
              {lines.length > 1 ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Take out task ${n}`}
                  onClick={() => {
                    setLines(
                      others.map((x) => ({
                        ...x,
                        stepOf: x.stepOf === l.key ? null : x.stepOf,
                        waitsFor: x.waitsFor.filter((w) => w !== l.key),
                      })),
                    );
                  }}
                >
                  Take out
                </button>
              ) : null}
            </div>
          </fieldset>
        );
      })}
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="button"
          onClick={() => {
            setLines([...lines, emptyLine(made)]);
            setMade(made + 1);
          }}
        >
          Add a task to it
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Save template
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Keeps a project's tasks as a template for the next one like it. */
export function SaveAsTemplate({ project }: { project: Project }) {
  const [kept, setKept] = useState<string | null>(null);
  return (
    <details>
      <summary>Use these tasks again for other projects</summary>
      <Card>
        <SpecForm
          specs={[{ key: 'name', label: 'Template name', required: true }]}
          initial={{ name: project.name }}
          submit="Save as template"
          onSubmit={async ({ name }) => {
            await call('templateFromProject', { projectId: project.id, name });
            setKept(String(name));
          }}
        />
        {kept === null ? null : (
          <p role="status">
            Saved “{kept}”. Choose it when you make a <a href="#/projects">new project</a>.
          </p>
        )}
      </Card>
    </details>
  );
}

// ---------------------------------------------------------------- Time away and time zones

const ZONES = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];

/** "Away until 5 Jan", for someone who is away now or will be. */
export function AwayBadge({ user: u }: { user: User }) {
  const today = boxTime(new Date()).slice(0, 10);
  if (u.awayFrom == null || u.awayUntil == null || u.awayUntil < today) return null;
  return (
    <Badge tone="warn">
      {u.awayFrom <= today
        ? `away until ${day(u.awayUntil)}`
        : `away from ${day(u.awayFrom)} until ${day(u.awayUntil)}`}
    </Badge>
  );
}

/** Your own days away and time zone; team managers can set them for everyone. */
export function AwayCard({ manages = false, saved }: { manages?: boolean; saved?: () => void }) {
  const me = useLoad<{ user: User }>('me');
  const all = useLoad<User[]>(manages ? 'users' : null);
  const team = useTeam();
  const [picked, setPicked] = useState<string | null>(null);
  const zoning = useAction();
  if (me.data === null || (manages && all.data === null)) {
    const error = me.error ?? all.error;
    return error === null ? <Loading what="time away" /> : <ErrorNote error={error} />;
  }
  const mine = me.data.user;
  const people = (all.data ?? [mine]).filter((u) => u.disabledAt === null);
  const u = people.find((x) => x.id === (picked ?? mine.id)) ?? mine;
  const reload = async () => {
    const now = await call<{ zone?: string }>('me');
    setZone(now.zone);
    me.reload();
    all.reload();
    saved?.();
  };
  return (
    <>
      <Card title="Time away and time zone">
        {manages ? (
          <Field label="For">
            <select
              aria-label="Whose time away"
              value={u.id}
              onChange={(e) => {
                setPicked(e.target.value);
              }}
            >
              {people.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.id === mine.id ? `${x.name} (me)` : x.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <p className="muted">
          On these days, new leads, tickets, tasks and bookings go to the stand-in. Work already
          given out stays where it is.
        </p>
        <SpecForm
          key={`away ${u.id} ${u.awayFrom ?? ''} ${u.awayUntil ?? ''} ${u.standInId ?? ''}`}
          specs={[
            { key: 'from', label: 'First day away', type: 'date', required: true },
            { key: 'until', label: 'Last day away', type: 'date', required: true },
            {
              key: 'standInId',
              label: 'Who stands in',
              type: 'select',
              options: team.members
                .filter((m) => m.id !== u.id)
                .map((m) => ({ value: m.id, label: m.name })),
            },
          ]}
          initial={{
            from: u.awayFrom ?? '',
            until: u.awayUntil ?? '',
            standInId: u.standInId ?? '',
          }}
          submit="Save time away"
          onSubmit={async (v) => {
            await call('setAway', { userId: u.id, away: { standInId: null, ...v } });
            await reload();
          }}
        />
        {u.awayFrom == null ? null : (
          <p className="row">
            <AwayBadge user={u} />
            <ActionButton
              label="Not away after all"
              run={async () => {
                await call('setAway', { userId: u.id, away: null });
                await reload();
              }}
            />
          </p>
        )}
        <form
          key={`zone ${u.id} ${u.timezone ?? ''}`}
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const zone = new FormData(e.currentTarget).get('timezone');
            void zoning.run(async () => {
              await call('setTimeZone', { userId: u.id, timezone: zone === '' ? null : zone });
              await reload();
            });
          }}
        >
          <select name="timezone" aria-label="Time zone" defaultValue={u.timezone ?? ''}>
            <option value="">Same time zone as the business</option>
            {[...new Set([...ZONES, ...(u.timezone == null ? [] : [u.timezone])])].map((z) => (
              <option key={z} value={z}>
                {z.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
          <button type="submit" disabled={zoning.busy}>
            Save time zone
          </button>
          <ErrorNote error={zoning.error} />
        </form>
        <p className="muted small">
          Times on screen and in reminders use this. Dates on invoices and in money reports always
          follow the business.
        </p>
      </Card>
      <WorkHoursCard people={people} meId={mine.id} />
    </>
  );
}

// ---------------------------------------------------------------- Own fields

/** The business's own fields on a ticket, quote or invoice; nothing when there are none. */
export function RecordFieldsCard({
  type,
  id,
  can,
}: {
  type: 'ticket' | 'quote' | 'invoice';
  id: string;
  can: Can;
}) {
  const fields = useLoad<CustomField[]>('customFields', { objectType: type });
  const values = useLoad<Record<string, unknown>>('ownFields', { type, id });
  const [done, setDone] = useState(false);
  if (fields.data === null || values.data === null || fields.data.length === 0) {
    return <ErrorNote error={fields.error ?? values.error} />;
  }
  const specs = customSpecs(fields.data);
  return (
    <Card title="Your own fields">
      <fieldset className="filter-rules" disabled={!can('saveOwnFields')}>
        <SpecForm
          key={JSON.stringify(values.data)}
          specs={specs}
          initial={customInitial(fields.data, values.data)}
          submit="Save fields"
          onSubmit={async (v) => {
            await call('saveOwnFields', { type, id, custom: recordPatch(specs, v).custom ?? {} });
            setDone(true);
            values.reload();
          }}
        >
          <Calculated fields={fields.data} custom={values.data} />
        </SpecForm>
      </fieldset>
      {done ? <p role="status">Saved.</p> : null}
      <p className="muted small">Only your team sees these.</p>
    </Card>
  );
}

/** The own fields of a call or meeting, for the form that logs one. */
export function LoggedFields({
  fields,
  values,
  onChange,
}: {
  fields: FieldSpec[];
  values: FormValues;
  onChange: (values: FormValues) => void;
}) {
  if (fields.length === 0) return null;
  return (
    <div className="form-grid">
      {fields.map((s) => (
        <SpecField
          key={s.key}
          spec={s}
          value={values[s.key]}
          onChange={(v) => {
            onChange({ ...values, [s.key]: v });
          }}
        />
      ))}
    </div>
  );
}

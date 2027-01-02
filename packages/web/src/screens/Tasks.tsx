import { TaskTabs } from './Night.js';
import { useEffect, useState } from 'react';
import { say } from '../language.js';
import { call, day, typedTime, type Page, type Task } from '../api.js';
import { AiBadge } from '../care.js';
import { OwnerFilter, OwnerSelect, useTeam } from '../owners.js';
import { TaskMore, TaskTypes } from './Work.js';
import { Badge, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';

/** The team's tasks. `focus` (from #/tasks/<id>, e.g. a search result) is shown and marked. */
export function Tasks({
  can,
  focus,
}: {
  can: (op: string) => boolean;
  focus?: string | undefined;
}) {
  const [status, setStatus] = useState<'open' | 'done'>('open');
  const team = useTeam();
  const [whose, setWhose] = useState('');
  const list = useLoad<Page<Task>>('tasks', {
    status,
    limit: 200,
    ...(whose === '' ? {} : { ownerId: whose }),
  });
  const types = useLoad<string[]>('taskTypes');
  const found = focus !== undefined && list.data?.items.some((t) => t.id === focus) === true;
  // A finished task is under "Done": look there when it is not in the to-do list.
  useEffect(() => {
    if (focus === undefined || list.data === null) return;
    if (found) document.getElementById(`task-${focus}`)?.scrollIntoView({ block: 'center' });
    else if (status === 'open') setStatus('done');
  }, [focus, found, list.data, status]);
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('normal');
  const [due, setDue] = useState('');
  const [repeat, setRepeat] = useState('');
  const [type, setType] = useState('');
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const action = useAction();
  return (
    <>
      <Header title="Tasks">
        <select
          aria-label="Show"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as 'open' | 'done');
          }}
        >
          <option value="open">To do</option>
          <option value="done">Done</option>
        </select>
        <OwnerFilter team={team} value={whose} onChange={setWhose} />
      </Header>
      <TaskTabs current="tasks" can={can} />
      {can('createTask') ? (
        <form
          className="row add-row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('createTask', {
                  task: {
                    title,
                    priority,
                    ...(due === '' ? {} : { dueAt: typedTime(`${due}T09:00`) }),
                    ...(repeat === '' ? {} : { repeat }),
                    ...(type === '' ? {} : { type }),
                    ...(ownerId === null ? {} : { ownerId }),
                  },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setTitle('');
                  setDue('');
                  setRepeat('');
                  setType('');
                  setOwnerId(null);
                }
                list.reload();
              });
          }}
        >
          <input
            aria-label="New task"
            placeholder="What needs doing?"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
          />
          <select
            aria-label="Priority"
            value={priority}
            onChange={(e) => {
              setPriority(e.target.value);
            }}
          >
            <option value="low">low</option>
            <option value="normal">normal</option>
            <option value="high">high</option>
          </select>
          <input
            type="date"
            aria-label="Due"
            value={due}
            onChange={(e) => {
              setDue(e.target.value);
            }}
          />
          <select
            aria-label="Repeats"
            value={repeat}
            onChange={(e) => {
              setRepeat(e.target.value);
            }}
          >
            <option value="">once</option>
            <option value="day">every day</option>
            <option value="week">every week</option>
            <option value="month">every month</option>
          </select>
          <select
            aria-label="Kind of task"
            value={type}
            onChange={(e) => {
              setType(e.target.value);
            }}
          >
            <option value="">any kind</option>
            {types.data?.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <OwnerSelect
            team={team}
            label="Who does it"
            nobody="Anyone"
            value={ownerId}
            onChange={setOwnerId}
          />
          <button type="submit" className="primary" disabled={title.trim() === '' || action.busy}>
            Add task
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? list.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="tasks" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>{status === 'open' ? 'Nothing to do.' : 'Nothing done yet.'}</Empty>
      ) : (
        <ul className="list tasks">
          {list.data.items.map((t) => {
            const late = t.status === 'open' && t.dueAt !== null && new Date(t.dueAt) < new Date();
            return (
              <li
                key={t.id}
                id={`task-${t.id}`}
                className="row between"
                aria-current={t.id === focus ? 'true' : undefined}
              >
                <label className="row">
                  <input
                    type="checkbox"
                    aria-label={`Done: ${t.title}`}
                    checked={t.status === 'done'}
                    disabled={!can('setTaskDone')}
                    onChange={() => {
                      void action
                        .run(() => call('setTaskDone', { id: t.id, done: t.status !== 'done' }))
                        .then(list.reload);
                    }}
                  />
                  <span className={t.status === 'done' ? 'struck' : ''}>{t.title}</span>
                  <AiBadge by={t.madeByAi} />
                  {t.contactId === null ? null : (
                    <a href={`#/contacts/${t.contactId}`} className="small">
                      contact
                    </a>
                  )}
                  {t.projectId == null ? null : (
                    <a href={`#/projects/${t.projectId}`} className="small">
                      project
                    </a>
                  )}
                </label>
                <span className="row">
                  {t.priority === 'normal' ? null : (
                    <Badge tone={t.priority === 'high' ? 'warn' : 'plain'}>{say(t.priority)}</Badge>
                  )}
                  {t.dueAt === null ? null : (
                    <Badge tone={late ? 'bad' : 'plain'}>due {day(t.dueAt)}</Badge>
                  )}
                  {t.repeat == null ? null : <Badge>{say(`every ${t.repeat}`)}</Badge>}
                </span>
                <TaskMore task={t} team={team} can={can} saved={list.reload} />
              </li>
            );
          })}
        </ul>
      )}
      {can('saveTaskTypes') ? <TaskTypes saved={types.reload} /> : null}
    </>
  );
}

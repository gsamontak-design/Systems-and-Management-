import { useState } from 'react';
import { call, day, typedTime, type Page, type Project, type Task } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { OwnerSelect, ownerName, useTeam } from '../owners.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { ProjectExpenses } from './Expenses.js';
import { TimelineCard } from './Timeline.js';
import { SaveAsTemplate, TaskMore, TemplatesCard, type ProjectTemplate } from './Work.js';
import { saveRecord } from '../saveRecord.js';
import { OthersOn } from '../others.js';

type Can = (op: string) => boolean;

/** Projects: a job for a customer, made of tasks. */
const STATUS: Record<Project['status'], string> = {
  planned: 'Planned',
  active: 'Under way',
  on_hold: 'On hold',
  done: 'Done',
};

function useFields(): FieldSpec[] {
  const customer = useCustomerFields();
  return [
    { key: 'name', label: 'Name', required: true },
    ...customer,
    { key: 'startsOn', label: 'Starts on', type: 'date' },
    { key: 'dueOn', label: 'Due on', type: 'date' },
    { key: 'details', label: 'Details', type: 'textarea', wide: true },
  ];
}

function StatusBadges({ project: p }: { project: Project }) {
  return (
    <>
      <Badge tone={p.status === 'done' ? 'good' : 'plain'}>{STATUS[p.status]}</Badge>
      {p.late ? <Badge tone="bad">Late</Badge> : null}
    </>
  );
}

function Progress({ project: p }: { project: Project }) {
  if (p.totalTasks === 0) return <span className="muted">No tasks yet</span>;
  return (
    <span className="row">
      <progress max={p.totalTasks} value={p.doneTasks} aria-label={`Progress of ${p.name}`} />
      {p.doneTasks} of {p.totalTasks} tasks done
    </span>
  );
}

export function Projects({ can }: { can: Can }) {
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const list = useLoad<Project[]>('projects', status === '' ? {} : { status });
  const team = useTeam();
  const fields = useFields();
  const templates = useLoad<ProjectTemplate[]>('projectTemplates');
  const [templateId, setTemplateId] = useState('');
  return (
    <>
      <Header title="Projects">
        <select
          aria-label="Show projects"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
          }}
        >
          <option value="">All</option>
          {Object.entries(STATUS).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        {can('createProject') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New project
          </button>
        ) : null}
      </Header>
      {adding ? (
        <Card title="New project">
          {(templates.data?.length ?? 0) === 0 ? null : (
            <Field label="Start from a template">
              <select
                value={templateId}
                onChange={(e) => {
                  setTemplateId(e.target.value);
                }}
              >
                <option value="">No, start empty</option>
                {templates.data?.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <SpecForm
            specs={fields}
            submit="Create project"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (project) => {
              const p = await call<Project>(
                templateId === '' ? 'createProject' : 'projectFromTemplate',
                {
                  project: { ...project, ownerId: team.meId },
                  ...(templateId === '' ? {} : { templateId }),
                },
              );
              go(`/projects/${p.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="projects" />
        ) : null
      ) : list.data.length === 0 ? (
        <Empty>No projects here. A project keeps the tasks for one job together.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Project</th>
              <th>Customer</th>
              <th>Status</th>
              <th>Progress</th>
              <th>Due</th>
              <th>Owner</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((p) => (
              <tr key={p.id}>
                <td>
                  <a href={`#/projects/${p.id}`}>{p.name}</a>
                </td>
                <td>
                  {[p.contactName, p.companyName].filter((x) => x !== null).join(', ') || '—'}
                </td>
                <td>
                  <StatusBadges project={p} />
                </td>
                <td>
                  <Progress project={p} />
                </td>
                <td>{day(p.dueOn)}</td>
                <td>{ownerName(team, p.ownerId)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {list.data === null || list.data.length === 0 ? null : (
        <TimelineCard can={can} changed={list.reload} />
      )}
      <ErrorNote error={templates.error} />
      {templates.data === null ? null : (
        <TemplatesCard templates={templates.data} can={can} saved={templates.reload} />
      )}
    </>
  );
}

export function ProjectPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ project: Project; tasks: Task[] }>('project', { id });
  const [editing, setEditing] = useState(false);
  const team = useTeam();
  const fields = useFields();
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="project" />;
  const { project: p, tasks } = data.data;
  const change = (patch: Record<string, unknown>) => {
    void action.run(() => call('updateProject', { id, patch })).then(data.reload);
  };
  return (
    <>
      <OthersOn kind="project" id={id} writing={editing} />
      <Header title={p.name}>
        <StatusBadges project={p} />
        {can('updateProject') ? (
          <>
            <select
              aria-label="Project status"
              value={p.status}
              onChange={(e) => {
                change({ status: e.target.value });
              }}
            >
              {Object.entries(STATUS).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
            <OwnerSelect
              team={team}
              label="Project owner"
              value={p.ownerId}
              onChange={(ownerId) => {
                change({ ownerId });
              }}
            />
            <button
              type="button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              Edit
            </button>
          </>
        ) : null}
        {can('deleteProject') ? (
          <ActionButton
            label="Delete"
            confirm="Delete this project? Its tasks stay in your task list."
            run={() => call('deleteProject', { id })}
            done={() => {
              go('/projects');
            }}
          />
        ) : null}
      </Header>
      <ErrorNote error={action.error} />
      <p>
        <a href="#/projects">← All projects</a>
      </p>
      {editing ? (
        <Card title="Edit project">
          <SpecForm
            specs={fields}
            initial={{
              name: p.name,
              companyId: p.companyId ?? '',
              contactId: p.contactId ?? '',
              startsOn: p.startsOn ?? '',
              dueOn: p.dueOn ?? '',
              details: p.details ?? '',
            }}
            submit="Save project"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (patch) => {
              const cleared = {
                companyId: null,
                contactId: null,
                startsOn: null,
                dueOn: null,
                details: null,
              };
              await saveRecord('updateProject', id, { ...cleared, ...patch }, p);
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title="Details">
          <Progress project={p} />
          <dl className="details">
            <dt>Company</dt>
            <dd>
              {p.companyId === null ? (
                '—'
              ) : (
                <a href={`#/companies/${p.companyId}`}>{p.companyName}</a>
              )}
            </dd>
            <dt>Person</dt>
            <dd>
              {p.contactId === null ? (
                '—'
              ) : (
                <a href={`#/contacts/${p.contactId}`}>{p.contactName ?? 'No name'}</a>
              )}
            </dd>
            <dt>Deal</dt>
            <dd>{p.dealId === null ? '—' : <a href={`#/deals/${p.dealId}`}>{p.dealName}</a>}</dd>
            <dt>Starts on</dt>
            <dd>{day(p.startsOn)}</dd>
            <dt>Due on</dt>
            <dd>{day(p.dueOn)}</dd>
            <dt>Owner</dt>
            <dd>{ownerName(team, p.ownerId)}</dd>
          </dl>
          {p.details === null ? null : <p className="pre">{p.details}</p>}
        </Card>
      )}
      <TimelineCard
        projectId={id}
        can={can}
        changed={data.reload}
        version={[p.startsOn, p.dueOn, tasks]}
      />
      <ProjectTasks project={p} tasks={tasks} can={can} saved={data.reload} />
      {can('templateFromProject') && tasks.length > 0 ? <SaveAsTemplate project={p} /> : null}
      <ProjectExpenses projectId={id} can={can} />
    </>
  );
}

/** A project's tasks: add a new one, bring in one from the task list, tick off, take out. */
function ProjectTasks({
  project,
  tasks,
  can,
  saved,
}: {
  project: Project;
  tasks: Task[];
  can: Can;
  saved: () => void;
}) {
  const team = useTeam();
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const others = useLoad<Page<Task>>(
    can('updateTask') ? 'tasks' : null,
    { status: 'open', limit: 500 },
    [tasks.map((t) => t.id)],
  );
  const free = others.data?.items.filter((t) => t.projectId == null) ?? [];
  const action = useAction();
  const move = (id: string, projectId: string | null) => {
    void action.run(() => call('updateTask', { id, patch: { projectId } })).then(saved);
  };
  return (
    <Card title="Tasks">
      {can('createTask') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('createTask', {
                  task: {
                    title,
                    projectId: project.id,
                    ...(due === '' ? {} : { dueAt: typedTime(`${due}T09:00`) }),
                  },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setTitle('');
                  setDue('');
                }
                saved();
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
          <input
            type="date"
            aria-label="Task due"
            value={due}
            onChange={(e) => {
              setDue(e.target.value);
            }}
          />
          <button type="submit" disabled={title.trim() === '' || action.busy}>
            Add task
          </button>
        </form>
      ) : null}
      {free.length === 0 ? null : (
        <select
          aria-label="Bring in a task"
          value=""
          disabled={action.busy}
          onChange={(e) => {
            move(e.target.value, project.id);
          }}
        >
          <option value="">Bring in a task from your list…</option>
          {free.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>
      )}
      <ErrorNote error={action.error} />
      {tasks.length === 0 ? <Empty>No tasks yet.</Empty> : null}
      <ul className="list">
        {tasks.map((t) => (
          <li key={t.id} className="row between">
            <label className="row">
              <input
                type="checkbox"
                checked={t.status === 'done'}
                disabled={!can('setTaskDone')}
                onChange={() => {
                  void action
                    .run(() => call('setTaskDone', { id: t.id, done: t.status !== 'done' }))
                    .then(saved);
                }}
              />
              <span className={t.status === 'done' ? 'struck' : ''}>{t.title}</span>
            </label>
            <span className="row">
              {t.dueAt === null ? null : <Badge>due {day(t.dueAt)}</Badge>}
              {can('updateTask') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Take ${t.title} out of the project`}
                  onClick={() => {
                    move(t.id, null);
                  }}
                >
                  Take out
                </button>
              ) : null}
            </span>
            <TaskMore task={t} team={team} can={can} saved={saved} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** On a contact, company or deal: its projects. A won deal can start one. */
export function ProjectsCard({
  link,
  can,
  startable = false,
}: {
  link: { contactId: string } | { companyId: string } | { dealId: string };
  can: Can;
  startable?: boolean;
}) {
  const list = useLoad<Project[]>(can('projects') ? 'projects' : null, link);
  const start = startable && 'dealId' in link && can('projectFromDeal') ? link.dealId : null;
  if (list.data === null || (list.data.length === 0 && start === null)) return null;
  return (
    <Card title={`Projects (${String(list.data.length)})`}>
      <ul className="plain">
        {list.data.map((p) => (
          <li key={p.id} className="row">
            <a href={`#/projects/${p.id}`}>{p.name}</a>
            <StatusBadges project={p} />
            <Progress project={p} />
          </li>
        ))}
      </ul>
      {list.data.length > 0 || start === null ? null : (
        <>
          <p className="muted">This deal is won. Start a project to plan the work.</p>
          <ActionButton
            label="Start a project"
            primary
            run={async () => {
              const p = await call<Project>('projectFromDeal', { dealId: start });
              go(`/projects/${p.id}`);
            }}
          />
        </>
      )}
    </Card>
  );
}

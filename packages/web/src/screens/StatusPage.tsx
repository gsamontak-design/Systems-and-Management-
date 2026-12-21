import { useState } from 'react';
import { call, when, type ServiceState, type StatusPageData } from '../api.js';
import { ActionButton, CopyBox, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;
type Service = StatusPageData['services'][number];
type Incident = StatusPageData['incidents'][number];
/** Every change answers with the page as it is now, and whether customers see it already. */
type Changed = StatusPageData & { live: boolean };

const STATE: Record<ServiceState, [string, string]> = {
  working: ['Working', 'good'],
  slow: ['Slow', 'warn'],
  down: ['Down', 'bad'],
  maintenance: ['Maintenance', 'plain'],
};
const STATES = Object.entries(STATE).map(([value, [label]]) => ({ value, label }));

const SERVICE_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Service name', required: true },
  { key: 'description', label: 'Short description' },
];

/** The public page that says what works and what doesn't. */
export function StatusPage({ can }: { can: Can }) {
  const page = useLoad<StatusPageData>('statusPage');
  const [form, setForm] = useState<'service' | 'problem' | null>(null);
  const [live, setLive] = useState<boolean | null>(null);
  const change = async (op: string, args: Record<string, unknown>) => {
    setLive((await call<Changed>(op, args)).live);
    page.reload();
  };
  if (page.data === null) {
    return page.error === null ? (
      <Loading what="the status page" />
    ) : (
      <ErrorNote error={page.error} />
    );
  }
  const { url, services, incidents } = page.data;
  const open = (which: 'service' | 'problem') => () => {
    setForm(which);
  };
  const close = () => {
    setForm(null);
  };
  return (
    <>
      <Header title="Status page">
        {can('createStatusService') ? (
          <button type="button" onClick={open('service')}>
            Add a service
          </button>
        ) : null}
        {can('openStatusIncident') ? (
          <button type="button" className="primary" onClick={open('problem')}>
            Report a problem
          </button>
        ) : null}
      </Header>
      <SupportTabs current="status" can={can} />
      <p className="muted">
        A public page that tells customers what works. Everyone can read every word on it, so leave
        out names and internal details.
      </p>
      {url === null ? (
        <p>Connect the relay in Settings to put this page online.</p>
      ) : (
        <CopyBox label="Address of the page" value={url} />
      )}
      {live === null || url === null ? null : (
        <p className="muted" role="status">
          {live ? 'Your customers see this now.' : 'Saved. SAM will try to publish it again soon.'}
        </p>
      )}
      <ErrorNote error={page.error} />
      {form === 'service' ? (
        <Card title="Add a service">
          <SpecForm
            specs={SERVICE_FIELDS}
            submit="Save service"
            onCancel={close}
            onSubmit={async (service) => {
              await change('createStatusService', { service });
              close();
            }}
          />
        </Card>
      ) : null}
      {form === 'problem' ? (
        <Card title="Report a problem">
          <SpecForm
            specs={[
              { key: 'title', label: 'What is wrong, in a few words', required: true },
              {
                key: 'serviceId',
                label: 'Which service (empty: all)',
                type: 'select',
                options: services.map((s) => ({ value: s.id, label: s.name })),
              },
              {
                key: 'state',
                label: 'State of that service',
                type: 'select',
                required: true,
                options: STATES.filter((s) => s.value !== 'working'),
              },
              { key: 'message', label: 'First update', type: 'textarea', required: true },
            ]}
            initial={{ state: 'down' }}
            submit="Publish problem"
            onCancel={close}
            onSubmit={async (incident) => {
              await change('openStatusIncident', { incident });
              close();
            }}
          />
        </Card>
      ) : null}
      <Card title="Services">
        {services.length === 0 ? (
          <Empty>No services yet. Add what your customers rely on, such as your web shop.</Empty>
        ) : (
          <ul className="list">
            {services.map((s) => (
              <ServiceRow key={s.id} service={s} can={can} change={change} />
            ))}
          </ul>
        )}
      </Card>
      <Card title="Problems">
        {incidents.length === 0 ? <Empty>No problems reported.</Empty> : null}
        {incidents.map((i) => (
          <IncidentRow key={i.id} incident={i} can={can} change={change} />
        ))}
      </Card>
    </>
  );
}

type Change = (op: string, args: Record<string, unknown>) => Promise<void>;

function ServiceRow({ service: s, can, change }: { service: Service; can: Can; change: Change }) {
  const [editing, setEditing] = useState(false);
  const action = useAction();
  const [label, tone] = STATE[s.state];
  if (editing) {
    return (
      <li>
        <SpecForm
          specs={SERVICE_FIELDS}
          initial={{ name: s.name, description: s.description ?? '' }}
          submit="Save service"
          onCancel={() => {
            setEditing(false);
          }}
          onSubmit={async (patch) => {
            await change('updateStatusService', {
              id: s.id,
              patch: { description: null, ...patch },
            });
            setEditing(false);
          }}
        />
      </li>
    );
  }
  return (
    <li className="row between">
      <span>
        <strong>{s.name}</strong> <Badge tone={tone}>{label}</Badge>{' '}
        <span className="muted">{s.description}</span>
        <ErrorNote error={action.error} />
      </span>
      <span className="row">
        {can('updateStatusService') ? (
          <>
            <select
              aria-label={`State of ${s.name}`}
              value={s.state}
              disabled={action.busy}
              onChange={(e) => {
                const state = e.target.value;
                void action.run(() =>
                  change('updateStatusService', { id: s.id, patch: { state } }),
                );
              }}
            >
              {STATES.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="small"
              aria-label={`Edit ${s.name}`}
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit
            </button>
          </>
        ) : null}
        {can('deleteStatusService') ? (
          <ActionButton
            label="Remove"
            confirm={`Take ${s.name} off the status page? Its problems go too.`}
            run={() => change('deleteStatusService', { id: s.id })}
          />
        ) : null}
      </span>
    </li>
  );
}

function IncidentRow({
  incident: i,
  can,
  change,
}: {
  incident: Incident;
  can: Can;
  change: Change;
}) {
  const [writing, setWriting] = useState(false);
  return (
    <section>
      <div className="row between">
        <h3>{i.title}</h3>
        <span className="row">
          <Badge tone={i.resolvedAt === null ? 'bad' : 'good'}>
            {i.resolvedAt === null ? 'Happening now' : 'Solved'}
          </Badge>
          {i.resolvedAt === null && can('addStatusUpdate') ? (
            <button
              type="button"
              aria-label={`Add an update to ${i.title}`}
              onClick={() => {
                setWriting(true);
              }}
            >
              Add an update
            </button>
          ) : null}
          {can('deleteStatusIncident') ? (
            <ActionButton
              label="Delete"
              confirm="Take this problem and its updates off the status page?"
              run={() => change('deleteStatusIncident', { id: i.id })}
            />
          ) : null}
        </span>
      </div>
      <p className="muted small">
        {i.serviceName ?? 'All services'} · since {when(i.startedAt)}
      </p>
      {writing ? (
        <SpecForm
          specs={[
            { key: 'message', label: 'Update', type: 'textarea', required: true },
            {
              key: 'state',
              label: 'New state (empty: no change)',
              type: 'select',
              options: STATES,
            },
            { key: 'resolved', label: 'This is solved', type: 'checkbox' },
          ]}
          submit="Publish update"
          onCancel={() => {
            setWriting(false);
          }}
          onSubmit={async (update) => {
            await change('addStatusUpdate', { id: i.id, update });
            setWriting(false);
          }}
        />
      ) : null}
      <ul className="plain">
        {i.updates.map((u) => (
          <li key={u.id}>
            <span className="muted small">{when(u.at)}</span>{' '}
            <span className="pre">{u.message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

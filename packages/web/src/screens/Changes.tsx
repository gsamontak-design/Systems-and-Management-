import { useState } from 'react';
import { call, when, type ChangeRequest, type Page, type Ticket } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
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
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;

/** Change requests: risky work, written down and approved before it is done. */
const STATUS: Record<ChangeRequest['status'], [string, string]> = {
  draft: ['Draft', 'plain'],
  pending: ['Waiting for a yes', 'warn'],
  approved: ['Approved', 'good'],
  rejected: ['Declined', 'bad'],
  done: ['Done', 'good'],
  failed: ['Failed', 'bad'],
};
const RISK = { low: 'Low risk', medium: 'Medium risk', high: 'High risk' };

function Badges({ change: c }: { change: ChangeRequest }) {
  const [label, tone] = STATUS[c.status];
  return (
    <>
      <Badge tone={tone}>{label}</Badge>
      <Badge tone={c.risk === 'high' ? 'bad' : 'plain'}>{RISK[c.risk]}</Badge>
    </>
  );
}

const FIELDS: FieldSpec[] = [
  { key: 'title', label: 'What will change', required: true, wide: true },
  { key: 'reason', label: 'Why', type: 'textarea', required: true },
  {
    key: 'risk',
    label: 'Risk',
    type: 'select',
    required: true,
    options: Object.entries(RISK).map(([value, label]) => ({ value, label })),
  },
  { key: 'startsAt', label: 'Planned start', type: 'datetime' },
  { key: 'endsAt', label: 'Planned end', type: 'datetime' },
  { key: 'undoPlan', label: 'How to undo it if it goes wrong', type: 'textarea' },
];

/** An ISO time as the date-and-time box shows it: the computer's own time zone. */
function localTime(iso: string | null): string {
  if (iso === null) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function Changes({ can }: { can: Can }) {
  const list = useLoad<ChangeRequest[]>('changeRequests');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Change requests">
        {can('createChangeRequest') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New change request
          </button>
        ) : null}
      </Header>
      <SupportTabs current="changes" can={can} />
      <p className="muted">
        Write down risky work before you do it: what, why, when, and how to undo it. An admin or the
        owner has to say yes before it can be marked as done.
      </p>
      {adding ? (
        <Card title="New change request">
          <SpecForm
            specs={FIELDS}
            initial={{ risk: 'medium' }}
            submit="Save change request"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (change) => {
              const c = await call<ChangeRequest>('createChangeRequest', { change });
              go(`/changes/${c.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="change requests" />
      ) : list.data.length === 0 ? (
        <Empty>No change requests yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Change</th>
              <th>Planned for</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((c) => (
              <tr key={c.id}>
                <td>
                  <a href={`#/changes/${c.id}`}>
                    {c.number}. {c.title}
                  </a>
                </td>
                <td>{c.startsAt === null ? '—' : when(c.startsAt)}</td>
                <td>
                  <Badges change={c} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function ChangePage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<ChangeRequest>('changeRequest', { id });
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState('');
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="change request" />;
  const c = data.data;
  const finished = c.status === 'done' || c.status === 'failed';
  const done = () => {
    setNote('');
    data.reload();
  };
  const withNote = note.trim() === '' ? {} : { note };
  return (
    <>
      <Header title={c.title}>
        <Badges change={c} />
        {!finished && can('updateChangeRequest') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {!finished && c.status !== 'approved' && can('deleteChangeRequest') ? (
          <ActionButton
            label="Delete"
            confirm="Delete this change request?"
            run={() => call('deleteChangeRequest', { id })}
            done={() => {
              go('/changes');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/changes">← All change requests</a>
      </p>
      {editing ? (
        <Card title="Edit change request">
          <p className="muted small">Any change to the plan needs a new yes.</p>
          <SpecForm
            specs={FIELDS}
            initial={{
              title: c.title,
              reason: c.reason,
              risk: c.risk,
              startsAt: localTime(c.startsAt),
              endsAt: localTime(c.endsAt),
              undoPlan: c.undoPlan ?? '',
            }}
            submit="Save change request"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (patch) => {
              await call('updateChangeRequest', {
                id,
                patch: { startsAt: null, endsAt: null, undoPlan: null, ...patch },
              });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title="The plan">
          <dl className="details">
            <dt>Why</dt>
            <dd className="pre">{c.reason}</dd>
            <dt>Planned time</dt>
            <dd>
              {c.startsAt === null ? 'Not set' : when(c.startsAt)}
              {c.endsAt === null ? '' : ` to ${when(c.endsAt)}`}
            </dd>
            <dt>How to undo it</dt>
            <dd className="pre">{c.undoPlan ?? 'Not written yet'}</dd>
          </dl>
        </Card>
      )}
      <Card title="Approval and result">
        <ul className="plain">
          {c.requestedAt === null ? null : (
            <li>
              {c.requestedByName ?? 'Someone'} asked for a yes on {when(c.requestedAt)}.
            </li>
          )}
          {c.decidedAt === null ? null : (
            <li>
              {c.decidedByName ?? 'Someone'} {c.status === 'rejected' ? 'declined' : 'approved'} it
              on {when(c.decidedAt)}
              {c.decisionNote === null ? '.' : `: ${c.decisionNote}`}
            </li>
          )}
          {c.finishedAt === null ? null : (
            <li>
              {c.status === 'done' ? 'Done' : 'It failed'} on {when(c.finishedAt)}
              {c.outcomeNote === null ? '.' : `: ${c.outcomeNote}`}
            </li>
          )}
        </ul>
        {c.status === 'draft' && can('requestChangeApproval') ? (
          <>
            <p className="muted">It needs a planned start and a way to undo it first.</p>
            <ActionButton
              primary
              label="Ask for approval"
              run={() => call('requestChangeApproval', { id })}
              done={done}
            />
          </>
        ) : null}
        {c.status === 'pending' && !can('decideChangeRequest') ? (
          <p className="muted">An admin or the owner has to say yes first.</p>
        ) : null}
        {(c.status === 'pending' && can('decideChangeRequest')) ||
        (c.status === 'approved' && can('finishChangeRequest')) ? (
          <Field label={c.status === 'pending' ? 'Note (optional)' : 'How it went (optional)'}>
            <input
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </Field>
        ) : null}
        {c.status === 'pending' && can('decideChangeRequest') ? (
          <div className="row">
            <ActionButton
              primary
              label="Approve"
              run={() => call('decideChangeRequest', { id, decision: 'approved', ...withNote })}
              done={done}
            />
            <ActionButton
              label="Decline"
              run={() => call('decideChangeRequest', { id, decision: 'rejected', ...withNote })}
              done={done}
            />
          </div>
        ) : null}
        {c.status === 'approved' && can('finishChangeRequest') ? (
          <div className="row">
            <ActionButton
              primary
              label="Mark as done"
              run={() => call('finishChangeRequest', { id, outcome: 'done', ...withNote })}
              done={done}
            />
            <ActionButton
              label="It failed"
              run={() => call('finishChangeRequest', { id, outcome: 'failed', ...withNote })}
              done={done}
            />
          </div>
        ) : null}
      </Card>
      <ChangeTickets change={c} can={!finished && can('updateChangeRequest')} saved={data.reload} />
    </>
  );
}

function ChangeTickets({
  change: c,
  can,
  saved,
}: {
  change: ChangeRequest;
  can: boolean;
  saved: () => void;
}) {
  const others = useLoad<Page<Ticket>>(can ? 'tickets' : null, { limit: 200 });
  const action = useAction();
  const linked = c.tickets.map((t) => t.id);
  const save = (ticketIds: string[]) => {
    void action
      .run(() => call('updateChangeRequest', { id: c.id, patch: { ticketIds } }))
      .then(saved);
  };
  const free = others.data?.items.filter((t) => !linked.includes(t.id)) ?? [];
  return (
    <Card title="Tickets about this">
      {!can || free.length === 0 ? null : (
        <select
          aria-label="Link a ticket"
          value=""
          disabled={action.busy}
          onChange={(e) => {
            save([...linked, e.target.value]);
          }}
        >
          <option value="">Link a ticket…</option>
          {free.map((t) => (
            <option key={t.id} value={t.id}>
              #{t.number} {t.subject}
            </option>
          ))}
        </select>
      )}
      <ErrorNote error={action.error} />
      {c.tickets.length === 0 ? <Empty>No tickets linked.</Empty> : null}
      <ul className="plain">
        {c.tickets.map((t) => (
          <li key={t.id} className="row">
            <a href={`#/tickets/${t.id}`}>
              #{t.number} {t.subject}
            </a>
            {can ? (
              <button
                type="button"
                className="link"
                aria-label={`Unlink ${t.subject}`}
                disabled={action.busy}
                onClick={() => {
                  save(linked.filter((x) => x !== t.id));
                }}
              >
                Unlink
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** On a ticket: the changes planned for it. */
export function TicketChanges({ changes }: { changes: ChangeRequest[] }) {
  if (changes.length === 0) return null;
  return (
    <Card title={`Change requests (${String(changes.length)})`}>
      <ul className="plain">
        {changes.map((c) => (
          <li key={c.id}>
            <a href={`#/changes/${c.id}`}>{c.title}</a> <Badges change={c} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** On the Approvals screen: changes waiting for a yes. Hidden when there are none. */
export function ChangeApprovalCard({ can }: { can: Can }) {
  const list = useLoad<ChangeRequest[]>('changeRequests');
  const waiting = (list.data ?? []).filter((c) => c.status === 'pending');
  if (waiting.length === 0) return <ErrorNote error={list.error} />;
  const decide = (id: string, decision: 'approved' | 'rejected') =>
    call('decideChangeRequest', { id, decision });
  return (
    <Card title="Change requests waiting for you">
      <ul className="list">
        {waiting.map((c) => (
          <li key={c.id} className="row between">
            <span>
              <a href={`#/changes/${c.id}`}>{c.title}</a> <Badge>{RISK[c.risk]}</Badge>
              <br />
              <span className="muted small">
                {c.requestedByName ?? 'Someone'} · planned for {when(c.startsAt)}
              </span>
            </span>
            {can('decideChangeRequest') ? (
              <span className="row">
                <ActionButton
                  primary
                  label="Approve"
                  run={() => decide(c.id, 'approved')}
                  done={list.reload}
                />
                <ActionButton
                  label="Decline"
                  run={() => decide(c.id, 'rejected')}
                  done={list.reload}
                />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

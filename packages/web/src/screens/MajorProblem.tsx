import { useState } from 'react';
import { call, when, type Ticket } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { OwnerSelect, useTeam } from '../owners.js';
import { Badge, Card, ErrorNote, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** core's MajorProblem. */
export interface MajorProblem {
  ticketId: string;
  number: number;
  subject: string;
  leadId: string | null;
  leadName: string | null;
  incidentId: string | null;
  startedAt: string;
  endedAt: string | null;
  cause: string | null;
  wentWell: string | null;
  changeNext: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  reports: number;
}

/** Above the list: what is going on now, and what nobody looked back on yet. */
export function MajorProblems({ can }: { can: Can }) {
  const list = useLoad<MajorProblem[]>(can('majorProblems') ? 'majorProblems' : null);
  const open = (list.data ?? []).filter((m) => m.reviewedAt === null);
  if (open.length === 0) return <ErrorNote error={list.error} />;
  return (
    <Card title="Major problems">
      <ul className="plain">
        {open.map((m) => (
          <li key={m.ticketId} className="row">
            <Badge tone={m.endedAt === null ? 'bad' : 'warn'}>
              {m.endedAt === null ? 'Going on now' : 'Over, look back'}
            </Badge>
            <a href={`#/tickets/${m.ticketId}`}>
              #{m.number} {m.subject}
            </a>
            <span className="muted">
              {m.leadName === null ? 'nobody in the lead' : `${m.leadName} leads`} ·{' '}
              {m.reports === 1 ? '1 customer told us' : `${String(m.reports)} customers told us`}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** On a ticket: one lead, updates in one place, and a look back once it is over. */
export function MajorCard({
  ticket,
  major,
  can,
  saved,
}: {
  ticket: Ticket;
  major: MajorProblem | null;
  can: Can;
  saved: () => void;
}) {
  const team = useTeam();
  const [starting, setStarting] = useState(false);
  const [lead, setLead] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [message, setMessage] = useState('');
  const [onPage, setOnPage] = useState(false);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  const id = ticket.id;
  if (major === null) {
    if (!can('startMajorProblem') || ticket.problemId !== null || ticket.mergedInto !== null) {
      return null;
    }
    const leads = lead ?? team.meId;
    return (
      <Card title="Major problem">
        {starting ? (
          <div className="row">
            <OwnerSelect
              team={team}
              label="Who leads"
              nobody="Choose who leads"
              value={leads}
              onChange={setLead}
            />
            <button
              type="button"
              className="primary"
              disabled={leads === null || action.busy}
              onClick={() => {
                void action
                  .run(() => call('startMajorProblem', { id, leadId: leads }))
                  .then((ok) => {
                    if (ok) saved();
                  });
              }}
            >
              Start
            </button>
          </div>
        ) : (
          <div className="row">
            <span className="muted">
              Something serious for many customers? Put one person in the lead.
            </span>
            <button
              type="button"
              onClick={() => {
                setStarting(true);
              }}
            >
              This is a major problem…
            </button>
          </div>
        )}
        <ErrorNote error={action.error} />
      </Card>
    );
  }
  const over = major.endedAt !== null;
  const send = (end: boolean) => {
    void action
      .run(async () => {
        const r = await call<{ live: boolean | null }>('updateMajorProblem', {
          id,
          update: {
            message,
            onStatusPage: onPage,
            ...(onPage && title.trim() !== '' ? { publicTitle: title } : {}),
            over: end,
          },
        });
        setNote(
          r.live === null
            ? 'Saved on this ticket, for your team.'
            : r.live
              ? 'Saved, and on your status page.'
              : 'Saved, but it is not online yet: see the Status page screen.',
        );
        setMessage('');
      })
      .then((ok) => {
        if (ok) saved();
      });
  };
  return (
    <Card
      title="Major problem"
      actions={<Badge tone={over ? 'good' : 'bad'}>{over ? 'Over' : 'Going on now'}</Badge>}
    >
      <dl className="details">
        <dt>In the lead</dt>
        <dd>
          {over || !can('setMajorLead') ? (
            (major.leadName ?? '—')
          ) : (
            <OwnerSelect
              team={team}
              label="In the lead"
              nobody="Choose who leads"
              value={major.leadId}
              disabled={action.busy}
              onChange={(leadId) => {
                if (leadId === null) return;
                void action.run(() => call('setMajorLead', { id, leadId })).then(saved);
              }}
            />
          )}
        </dd>
        <dt>Started</dt>
        <dd>{when(major.startedAt)}</dd>
        {over ? (
          <>
            <dt>Over</dt>
            <dd>{when(major.endedAt)}</dd>
          </>
        ) : null}
        <dt>Customers who told us</dt>
        <dd>{major.reports}</dd>
        <dt>Status page</dt>
        <dd>{major.incidentId === null ? 'Not on it' : <a href="#/status">On it</a>}</dd>
      </dl>
      {over || !can('updateMajorProblem') ? null : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send(false);
          }}
        >
          <textarea
            aria-label="Update on the problem"
            placeholder="What do we know, and what happens next?"
            rows={3}
            value={message}
            onChange={(e) => {
              setMessage(e.target.value);
            }}
          />
          <label className="check">
            <input
              type="checkbox"
              checked={onPage}
              onChange={(e) => {
                setOnPage(e.target.checked);
              }}
            />
            Put these words on your public status page too
          </label>
          {onPage && major.incidentId === null ? (
            <input
              aria-label="Public name of the problem"
              placeholder="What the status page calls it"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          ) : null}
          <div className="row">
            <button
              type="submit"
              className="primary"
              disabled={message.trim() === '' || action.busy}
            >
              Add update
            </button>
            <button
              type="button"
              disabled={message.trim() === '' || action.busy}
              onClick={() => {
                send(true);
              }}
            >
              Add update: it is over
            </button>
            {major.incidentId === null && can('cancelMajorProblem') ? (
              <ActionButton
                label="It is not a major problem"
                run={() => call('cancelMajorProblem', { id })}
                done={saved}
              />
            ) : null}
          </div>
        </form>
      )}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={action.error} />
      {!over ? null : major.reviewedAt !== null && !reviewing ? (
        <>
          <dl className="details">
            <dt>Why it happened</dt>
            <dd className="pre">{major.cause}</dd>
            <dt>What went well</dt>
            <dd className="pre">{major.wentWell}</dd>
            <dt>What we change</dt>
            <dd className="pre">{major.changeNext}</dd>
          </dl>
          <p className="muted small">
            Looked back on {when(major.reviewedAt)} by {major.reviewedBy}
          </p>
          {can('reviewMajorProblem') ? (
            <button
              type="button"
              onClick={() => {
                setReviewing(true);
              }}
            >
              Change the look back
            </button>
          ) : null}
        </>
      ) : can('reviewMajorProblem') ? (
        <SpecForm
          specs={[
            { key: 'cause', label: 'Why it happened', type: 'textarea', required: true },
            { key: 'wentWell', label: 'What went well', type: 'textarea', required: true },
            {
              key: 'changeNext',
              label: 'What we change so it does not happen again',
              type: 'textarea',
              required: true,
            },
          ]}
          initial={{
            cause: major.cause ?? '',
            wentWell: major.wentWell ?? '',
            changeNext: major.changeNext ?? '',
          }}
          submit="Save the look back"
          onSubmit={async (review) => {
            await call('reviewMajorProblem', { id, review });
            setReviewing(false);
            saved();
          }}
        />
      ) : null}
    </Card>
  );
}

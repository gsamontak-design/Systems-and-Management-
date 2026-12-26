import { useState } from 'react';
import { call, when, type Page, type Ticket, type TicketStep } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, useAction, useLoad } from '../ui.js';
import { say } from '../language.js';

type Can = (op: string) => boolean;

/** A ticket's checklist: add, tick, untick and remove steps. */
export function ChecklistCard({
  ticketId,
  steps,
  can,
  saved,
}: {
  ticketId: string;
  steps: TicketStep[];
  can: Can;
  saved: () => void;
}) {
  const [text, setText] = useState('');
  const action = useAction();
  const done = steps.filter((s) => s.doneAt !== null).length;
  return (
    <Card
      title="Checklist"
      actions={
        steps.length === 0 ? undefined : (
          <Badge tone={done === steps.length ? 'good' : 'plain'}>
            {done} of {steps.length} done
          </Badge>
        )
      }
    >
      <ul className="plain">
        {steps.map((s) => (
          <li key={s.id} className="row between">
            <label className="row">
              <input
                type="checkbox"
                checked={s.doneAt !== null}
                disabled={!can('setTicketStepDone') || action.busy}
                onChange={() => {
                  void action
                    .run(() => call('setTicketStepDone', { id: s.id, done: s.doneAt === null }))
                    .then(saved);
                }}
              />
              <span className={s.doneAt === null ? '' : 'struck'}>{s.text}</span>
              {s.because === null ? null : (
                <span className="muted small">because of “{s.because}”</span>
              )}
            </label>
            <span className="row">
              {s.doneAt === null ? null : (
                <span className="muted small">
                  {s.doneBy}, {when(s.doneAt)}
                </span>
              )}
              {can('removeTicketStep') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove step ${s.text}`}
                  onClick={() => {
                    void action.run(() => call('removeTicketStep', { id: s.id })).then(saved);
                  }}
                >
                  Remove
                </button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {can('addTicketStep') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() => call('addTicketStep', { ticketId, text }))
              .then((ok) => {
                if (ok) setText('');
                saved();
              });
          }}
        >
          <input
            aria-label="New step"
            placeholder="Add a step"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
          <button type="submit" disabled={text.trim() === '' || action.busy}>
            Add step
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error} />
    </Card>
  );
}

const isOpen = (t: Ticket) => t.status !== 'solved' && t.status !== 'closed';

/** Several customers, one problem: the reports of this ticket, or the main ticket it reports to. */
export function LinkedCard({
  ticket,
  linked,
  problem,
  can,
  saved,
}: {
  ticket: Ticket;
  linked: Ticket[];
  problem: Ticket | null;
  can: Can;
  saved: () => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const open = useLoad<Page<Ticket>>(choosing ? 'tickets' : null, {
    status: ['new', 'open', 'pending'],
    limit: 500,
  });
  const action = useAction();
  const waiting = linked.filter(isOpen).length;
  const link = (ticketId: string, problemId: string | null) => {
    void action.run(() => call('linkTicket', { ticketId, problemId })).then(saved);
  };
  const unlink = (t: Ticket) =>
    can('linkTicket') ? (
      <button
        type="button"
        className="link"
        aria-label={`Unlink #${String(t.number)}`}
        onClick={() => {
          // From the main ticket this unlinks one report; from a report, the report itself.
          link(t.id === problem?.id ? ticket.id : t.id, null);
        }}
      >
        Unlink
      </button>
    ) : null;
  return (
    <Card
      title={linked.length === 0 ? 'Same problem' : `Linked tickets (${String(linked.length)})`}
    >
      {problem === null ? null : (
        <p className="row">
          This is one report of{' '}
          <a href={`#/tickets/${problem.id}`}>
            #{problem.number} {problem.subject}
          </a>
          <Badge>{say(problem.status)}</Badge>
          {unlink(problem)}
        </p>
      )}
      <ul className="plain">
        {linked.map((t) => (
          <li key={t.id} className="row">
            <a href={`#/tickets/${t.id}`}>
              #{t.number} {t.subject}
            </a>
            <Badge tone={isOpen(t) ? 'plain' : 'good'}>{say(t.status)}</Badge>
            {unlink(t)}
          </li>
        ))}
      </ul>
      {can('solveLinkedTickets') ? (
        <SolveLinked ticket={ticket} waiting={waiting} saved={saved} />
      ) : null}
      {problem !== null || linked.length > 0 || ticket.mergedInto !== null ? null : !can(
          'linkTicket',
        ) ? (
        <p className="muted">Not linked to another ticket.</p>
      ) : choosing ? (
        <select
          aria-label="Main ticket"
          value=""
          disabled={action.busy}
          onChange={(e) => {
            link(ticket.id, e.target.value);
          }}
        >
          <option value="">Choose the main ticket for this problem</option>
          {(open.data?.items ?? [])
            .filter((t) => t.id !== ticket.id && t.problemId === null)
            .map((t) => (
              <option key={t.id} value={t.id}>
                #{t.number} {t.subject}
              </option>
            ))}
        </select>
      ) : (
        <div className="row">
          <span className="muted">Has another customer told you about the same problem?</span>
          <button
            type="button"
            onClick={() => {
              setChoosing(true);
            }}
          >
            Link to a main ticket…
          </button>
        </div>
      )}
      <ErrorNote error={action.error ?? open.error} />
    </Card>
  );
}

/** Once the main ticket is solved: one message to every customer who reported it. */
function SolveLinked({
  ticket,
  waiting,
  saved,
}: {
  ticket: Ticket;
  waiting: number;
  saved: () => void;
}) {
  const [body, setBody] = useState(
    'Good news: the problem you told us about is fixed. Write back if you still see it and we will take another look.',
  );
  const [result, setResult] = useState<string | null>(null);
  if (result !== null) return <p role="status">{result}</p>;
  if (waiting === 0 || isOpen(ticket)) return null;
  const label = `Also solve the ${waiting === 1 ? 'linked ticket' : `${String(waiting)} linked tickets`}`;
  return (
    <>
      <p>This ticket is solved. Send this to the customers still waiting?</p>
      <textarea
        aria-label="Message to linked customers"
        rows={3}
        value={body}
        onChange={(e) => {
          setBody(e.target.value);
        }}
      />
      <ActionButton
        label={label}
        primary
        run={async () => {
          const r = await call<{ solved: number; problems: { number: number; message: string }[] }>(
            'solveLinkedTickets',
            { id: ticket.id, body },
          );
          setResult(
            [
              `Solved ${String(r.solved)}.`,
              ...r.problems.map((p) => `#${String(p.number)}: ${p.message}`),
            ].join(' '),
          );
        }}
        done={saved}
      />
    </>
  );
}

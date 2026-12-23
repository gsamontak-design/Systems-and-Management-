import { useState } from 'react';
import { call, when } from '../api.js';
import type { Definition } from '../flow.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { FlowChanges } from './FlowChanges.js';

type Can = (op: string) => boolean;

interface Check {
  on: boolean;
  version: number;
  status: 'none' | 'waiting' | 'approved' | 'declined';
  running: number | null;
  note: string | null;
  askedBy: string | null;
  askedAt: string | null;
  decidedBy: string | null;
  answer: string | null;
  mayDecide: boolean;
  before: Definition | null;
}

/** In the editor: a colleague's look before a version runs. Nothing while that is off. */
export function CheckCard({
  id,
  version,
  definition,
  dirty,
  can,
  done,
}: {
  id: string;
  version: number;
  definition: Definition;
  dirty: boolean;
  can: Can;
  done: () => void;
}) {
  const check = useLoad<Check>('workflowCheck', { id }, [version]);
  const [note, setNote] = useState('');
  const c = check.data;
  if (c === null) return <ErrorNote error={check.error} />;
  if (!c.on) return null;
  const after = () => {
    setNote('');
    check.reload();
    done();
  };
  const decide = (approved: boolean) =>
    call('decideWorkflowCheck', { id, version: c.version, approved, answer: note });
  return (
    <Card title="A colleague’s look">
      {c.running === null ? null : (
        <p>
          Version {c.running} keeps running until version {c.version} has its yes.
        </p>
      )}
      {c.status === 'approved' ? (
        <p>
          <Badge tone="good">Looked at</Badge>{' '}
          {c.decidedBy === null ? c.answer : `${c.decidedBy} said yes.`}
        </p>
      ) : c.status === 'waiting' ? (
        <p>
          <Badge tone="warn">Waiting for a look</Badge> Asked by {c.askedBy ?? 'someone'},{' '}
          {when(c.askedAt)}.{c.note === null ? '' : ` “${c.note}”`}
        </p>
      ) : c.status === 'declined' ? (
        <p>
          <Badge tone="bad">Not yet</Badge> {c.decidedBy ?? 'Someone'} said no
          {c.answer === null || c.answer === '' ? '.' : `: “${c.answer}”`}
        </p>
      ) : (
        <p>Someone else looks at this version before it runs.</p>
      )}
      {c.status === 'waiting' && c.before !== null ? (
        <FlowChanges before={c.before} after={definition} names={['Last yes', 'Now']} />
      ) : null}
      {dirty ? <p className="muted small">Save your changes first.</p> : null}
      {c.status === 'waiting' && !c.mayDecide ? (
        <p className="muted small">Someone who did not work on it has to answer.</p>
      ) : null}
      {(c.mayDecide && can('decideWorkflowCheck')) ||
      (['none', 'declined'].includes(c.status) && can('requestWorkflowCheck')) ? (
        <Field label="A few words (optional)">
          <input
            value={note}
            maxLength={1000}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </Field>
      ) : null}
      {dirty ? null : c.mayDecide && can('decideWorkflowCheck') ? (
        <div className="row">
          <ActionButton primary label="Yes, it can run" run={() => decide(true)} done={after} />
          <ActionButton label="Not yet" run={() => decide(false)} done={after} />
        </div>
      ) : ['none', 'declined'].includes(c.status) && can('requestWorkflowCheck') ? (
        <ActionButton
          primary
          label="Ask for a look"
          run={() => call('requestWorkflowCheck', { id, note })}
          done={after}
        />
      ) : null}
    </Card>
  );
}

/** On the Approvals screen: the setting, and the automations waiting for a look. */
export function AutomationChecksCard({ can }: { can: Can }) {
  const data = useLoad<{
    on: boolean;
    items: {
      workflowId: string;
      name: string;
      version: number;
      askedBy: string | null;
      askedAt: string;
    }[];
  }>('automationChecks');
  const [chosen, setChosen] = useState<boolean | null>(null);
  const action = useAction();
  if (data.data === null) return <ErrorNote error={data.error} />;
  const { items } = data.data;
  const on = chosen ?? data.data.on;
  return (
    <Card title="New and changed automations">
      <label className="check">
        <input
          type="checkbox"
          checked={on}
          disabled={action.busy || !can('setAutomationChecks')}
          onChange={(e) => {
            const next = e.target.checked;
            setChosen(next);
            void action
              .run(() => call('setAutomationChecks', { on: next }))
              .then((ok) => {
                if (!ok) setChosen(null);
                data.reload();
              });
          }}
        />
        A colleague looks at an automation before it runs
      </label>
      <p className="muted small">
        {on
          ? 'Whoever made or changed it can’t say yes to it themselves, unless nobody else could. If you turn this off, changes that are waiting start running at once.'
          : 'What runs now keeps running when you turn this on.'}
      </p>
      <ErrorNote error={action.error} />
      {!on ? null : items.length === 0 ? (
        <Empty>No automation is waiting.</Empty>
      ) : (
        <ul className="list">
          {items.map((i) => (
            <li key={i.workflowId}>
              <a href={`#/automations/${i.workflowId}`}>{i.name}</a>{' '}
              <span className="muted small">
                version {i.version} · asked by {i.askedBy ?? 'someone'} · {when(i.askedAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

interface Move {
  id: string;
  name: string;
  state: 'new' | 'different';
  changedThere: boolean;
  missing: string[];
  before: Definition | null;
  after: Definition;
}

/** In the practice copy: what differs from the real SAM, and moving it over when it is ready. */
export function PracticeMoves({ can }: { can: Can }) {
  const list = useLoad<Move[]>('practiceMoves');
  const [open, setOpen] = useState<string | null>(null);
  const [moved, setMoved] = useState<string | null>(null);
  if (list.data === null) return <ErrorNote error={list.error} />;
  return (
    <Card title="Move to the real SAM">
      <p className="muted small">
        Try an automation here first, then move it over. A new one arrives switched off. It uses the
        real SAM’s own emails and lists of the same name, so changes to those stay here.
      </p>
      {moved === null ? null : <p role="status">{moved}</p>}
      {list.data.length === 0 ? (
        <Empty>Every automation here is the same as in the real SAM.</Empty>
      ) : (
        <ul className="list">
          {list.data.map((m) => (
            <li key={m.id}>
              <div className="row between">
                <span>
                  <strong>{m.name}</strong>{' '}
                  <Badge>{m.state === 'new' ? 'only here' : 'different'}</Badge>
                </span>
                {can('moveToReal') ? (
                  <button
                    type="button"
                    className="small"
                    onClick={() => {
                      setOpen(open === m.id ? null : m.id);
                    }}
                  >
                    {open === m.id ? 'Hide' : `Look at “${m.name}”`}
                  </button>
                ) : null}
              </div>
              {open !== m.id ? null : (
                <>
                  {m.before === null ? null : (
                    <FlowChanges before={m.before} after={m.after} names={['Real SAM', 'Here']} />
                  )}
                  {m.missing.length === 0 ? null : (
                    <p className="error">The real SAM needs this first: {m.missing.join('; ')}.</p>
                  )}
                  {m.changedThere ? (
                    <p className="error">
                      Someone changed it in the real SAM since this copy was made. Moving yours over
                      replaces that change; the older version stays under Versions.
                    </p>
                  ) : null}
                  {m.missing.length > 0 ? null : (
                    <ActionButton
                      primary
                      label={m.changedThere ? 'Move it over anyway' : 'Move it over'}
                      run={() => call('moveToReal', { id: m.id, evenIfChanged: m.changedThere })}
                      done={() => {
                        setMoved(
                          m.state === 'new'
                            ? `“${m.name}” is in the real SAM now, switched off.`
                            : `The real “${m.name}” has your changes now.`,
                        );
                        setOpen(null);
                        list.reload();
                      }}
                    />
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

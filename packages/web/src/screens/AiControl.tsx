import { useState } from 'react';
import { boxTime, call, typedTime, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Can = (op: string) => boolean;

interface AiStop {
  at: string;
  by: string | null;
}
type Kind = 'contact' | 'company' | 'deal' | 'task' | 'ticket';
interface UndoItem {
  recordType: Kind;
  recordId: string;
  recordName: string;
  label: string;
  now: string | null;
  back: string | null;
  changedBy: string;
  changedAt: string;
  kept: string | null;
}
interface UndoPlan {
  items: UndoItem[];
  made: { type: Kind; id: string; name: string; madeBy: string }[];
  more: boolean;
}

const PATHS: Record<Kind, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
  task: 'tasks',
  ticket: 'tickets',
};
const KIND: Record<Kind, string> = {
  contact: 'Contact',
  company: 'Company',
  deal: 'Deal',
  task: 'Task',
  ticket: 'Ticket',
};

const stoppedText = (stop: AiStop) =>
  `All AI has been switched off since ${when(stop.at)}${stop.by === null ? '' : `, by ${stop.by}`}.`;

/** Shown on every screen while AI is stopped, so nobody wonders why it doesn't answer. */
export function AiStoppedNote({ place }: { place: string }) {
  const stop = useLoad<AiStop | null>('aiStopped', {}, [place]);
  if (stop.data === null) return null;
  return (
    <p className="ai-stopped" role="status">
      {stoppedText(stop.data)} <a href="#/ai">See more</a>
    </p>
  );
}

/** The one button that stops every AI, and turns it back on. */
export function AiStopCard({ can, changed }: { can: Can; changed: () => void }) {
  const stop = useLoad<AiStop | null>('aiStopped');
  const set = (stopped: boolean) => async () => {
    await call('setAiStopped', { stopped });
    stop.reload();
    changed();
  };
  return (
    <Card title="Switch off all AI">
      <ErrorNote error={stop.error} />
      <p>
        {stop.data === null
          ? 'AI is on. One button stops all of it: the AI on this computer, AI steps in automations, your AI agents and the apps connected to them, and AI apps outside SAM such as Claude or Codex, which can then no longer read or change anything.'
          : stoppedText(stop.data)}
      </p>
      <p className="muted">
        {stop.data === null
          ? 'Automations that reach an AI step wait there. Everything else in SAM keeps working, and all your AI settings are kept.'
          : 'Turning it back on brings back every AI setting as it was. Automations waiting at an AI step carry on within about 15 minutes.'}
      </p>
      {!can('setAiStopped') ? (
        <p className="muted">Only an owner or admin can change this.</p>
      ) : stop.data === null ? (
        <ActionButton key="stop" label="Switch off all AI" run={set(true)} />
      ) : (
        <ActionButton key="start" primary label="Turn AI back on" run={set(false)} />
      )}
    </Card>
  );
}

/** Keeping AI in check: the stop button, and undoing what the AI changed. */
export function AiControl({ can, changed }: { can: Can; changed: () => void }) {
  return (
    <>
      <Header title="AI control" />
      <SettingsTabs current="ai" can={can} />
      <AiStopCard can={can} changed={changed} />
      {can('undoAiChanges') ? <UndoCard /> : null}
    </>
  );
}

function UndoCard() {
  const [from, setFrom] = useState(() => boxTime(new Date(Date.now() - 86_400_000)));
  const [to, setTo] = useState(() => boxTime(new Date(Date.now() + 60_000)));
  const [plan, setPlan] = useState<UndoPlan | null>(null);
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  const period = () => ({ from: typedTime(from), to: typedTime(to) });
  const changing = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setPlan(null);
    setDone(false);
  };
  const back = plan?.items.filter((i) => i.kept === null) ?? [];
  const kept = plan?.items.filter((i) => i.kept !== null) ?? [];
  return (
    <Card title="Undo what the AI changed">
      <p>
        Puts back the details the AI changed on contacts, companies and deals in a period. If
        someone changed the same detail afterwards, theirs stays. You see everything first.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            setDone(false);
            setPlan(await call<UndoPlan>('previewAiUndo', period()));
          });
        }}
      >
        <Field label="From">
          <input type="datetime-local" required value={from} onChange={changing(setFrom)} />
        </Field>
        <Field label="To">
          <input type="datetime-local" required value={to} onChange={changing(setTo)} />
        </Field>
        <button type="submit" disabled={busy}>
          Show what would be undone
        </button>
      </form>
      <ErrorNote error={error} />
      {plan === null ? null : (
        <>
          {done ? (
            <p role="status">
              {`Undone: ${String(back.length)} ${back.length === 1 ? 'change' : 'changes'}. It is in each record's history and in Activity.`}
            </p>
          ) : null}
          {back.length === 0 ? (
            <Empty>No AI changes to undo in this period.</Empty>
          ) : (
            <>
              <h3>{done ? 'Put back' : 'Will be put back'}</h3>
              <Changes items={back} />
              {done ? null : (
                <p>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => {
                      void run(async () => {
                        setPlan(await call<UndoPlan>('undoAiChanges', period()));
                        setDone(true);
                      });
                    }}
                  >
                    {`Undo ${String(back.length)} AI ${back.length === 1 ? 'change' : 'changes'}`}
                  </button>
                </p>
              )}
              {plan.more ? (
                <p className="muted">
                  There are more changes than fit in one go. Undo these, then look again.
                </p>
              ) : null}
            </>
          )}
          {kept.length === 0 ? null : (
            <>
              <h3>Stays as it is</h3>
              <ul className="list">
                {kept.map((i) => (
                  <li key={`${i.recordId} ${i.label} ${i.changedAt}`}>
                    <a href={`#/${PATHS[i.recordType]}/${i.recordId}`}>{i.recordName}</a>, {i.label}
                    : {i.kept}
                  </li>
                ))}
              </ul>
            </>
          )}
          {plan.made.length === 0 ? null : (
            <>
              <h3>Made by AI in this period</h3>
              <p className="muted">
                Undoing does not remove these. Open one to check it, and archive or delete it there
                if you don't want it.
              </p>
              <ul className="list">
                {plan.made.map((m) => (
                  <li key={m.id}>
                    {KIND[m.type]}: <a href={`#/${PATHS[m.type]}/${m.id}`}>{m.name}</a>{' '}
                    <span className="muted small">{m.madeBy}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      <p className="muted small">
        Can't be undone here: emails and texts already sent, notes, and anything an automation did
        because of a change. AI changes approved before this version of SAM are recorded under the
        name of the person who approved them, so they are not listed.
      </p>
    </Card>
  );
}

function Changes({ items }: { items: UndoItem[] }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Record</th>
          <th>Detail</th>
          <th>The AI made it</th>
          <th>Goes back to</th>
          <th>Changed by</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={`${i.recordId} ${i.label} ${i.changedAt}`}>
            <td>
              <a href={`#/${PATHS[i.recordType]}/${i.recordId}`}>{i.recordName}</a>
            </td>
            <td>{i.label}</td>
            <td>{i.now ?? 'empty'}</td>
            <td>
              <strong>{i.back ?? 'empty'}</strong>
            </td>
            <td>
              {i.changedBy}
              <br />
              <span className="muted small">{when(i.changedAt)}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Undo for one AI change in a record's history: says what will happen, then does it. */
export function UndoOne({
  changeId,
  label,
  done,
}: {
  changeId: string;
  label: string;
  done: () => void;
}) {
  const [item, setItem] = useState<UndoItem | null>(null);
  const { busy, error, run } = useAction();
  if (item === null) {
    return (
      <>
        <button
          type="button"
          className="link"
          aria-label={`Undo the AI's change to ${label}`}
          disabled={busy}
          onClick={() => {
            void run(async () => {
              const plan = await call<UndoPlan>('previewAiUndo', { changeId });
              setItem(plan.items[0] ?? null);
            });
          }}
        >
          Undo
        </button>
        <ErrorNote error={error} />
      </>
    );
  }
  return (
    <div className="row small">
      {item.kept === null ? (
        <>
          <span>
            Put {label} back to <strong>{item.back ?? 'empty'}</strong>?
          </span>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              void run(() => call('undoAiChanges', { changeId })).then((ok) => {
                if (!ok) return;
                setItem(null);
                done();
              });
            }}
          >
            Yes, undo it
          </button>
        </>
      ) : (
        <span role="status">{item.kept}</span>
      )}
      <button
        type="button"
        onClick={() => {
          setItem(null);
        }}
      >
        {item.kept === null ? 'Leave it' : 'Close'}
      </button>
      <ErrorNote error={error} />
    </div>
  );
}

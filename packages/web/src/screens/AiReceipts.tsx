import { useState } from 'react';
import { downloadFrom, when } from '../api.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { RecordPicker } from './RecordPicker.js';

interface Receipts {
  lines: {
    seq: number;
    at: string;
    kind: 'answer' | 'decision';
    job: string;
    who: string | null;
    model: string | null;
    about: { id: string; name: string }[];
    said: string;
  }[];
  state: { lines: number; brokenAt: number | null; signedAt: string | null; key: string | null };
}

/** The sealed log of the AI, and the report for a customer who complains. */
export function AiReceipts({ can }: { can: (op: string) => boolean }) {
  const [contactId, setContactId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const period = {
    ...(contactId === '' ? {} : { contactId }),
    ...(from === '' ? {} : { from }),
    ...(to === '' ? {} : { to }),
  };
  const { data, error } = useLoad<Receipts>('aiReceipts', { period });
  const action = useAction();
  const state = data?.state;
  return (
    <>
      <Header title="AI receipts" />
      <SettingsTabs current="ai-receipts" can={can} />
      <p>
        Every answer of the AI and every yes or no of a person is a line here. Each line is sealed
        to the one before it and signed once a day, so nobody can change or remove one without it
        showing.
      </p>
      <ErrorNote error={error} />
      {state === undefined ? null : (
        <p>
          {state.brokenAt === null ? (
            <Badge tone="good">whole</Badge>
          ) : (
            <Badge tone="bad">changed</Badge>
          )}{' '}
          {state.brokenAt === null
            ? `${String(state.lines)} ${state.lines === 1 ? 'line' : 'lines'}, all in order.`
            : `Line ${String(state.brokenAt)} was changed outside SAM.`}{' '}
          {state.signedAt === null
            ? 'Not signed yet.'
            : `Signed ${when(state.signedAt)}, key ${state.key ?? ''}.`}
        </p>
      )}
      <Card title="Report for a complaint">
        <p>
          Choose a customer, a period or both. You get a PDF in plain words, the sealed lines, and a
          page that checks them without SAM. Other customers’ names and lines are hidden.
        </p>
        <div className="form-grid">
          <RecordPicker type="contact" label="Customer" value={contactId} onChange={setContactId} />
          <Field label="From">
            <input
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
              }}
            />
          </Field>
          <Field label="To">
            <input
              type="date"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
              }}
            />
          </Field>
        </div>
        <ErrorNote error={action.error} />
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => {
            void action.run(() => downloadFrom('exportAiReceipts', { period }, 'ai-receipts.zip'));
          }}
        >
          Make the report
        </button>
      </Card>
      {data === null ? (
        <Loading what="the log" />
      ) : data.lines.length === 0 ? (
        <Empty>The AI did nothing here yet.</Empty>
      ) : (
        <Card title="Newest lines">
          <ul className="list">
            {data.lines.map((l) => (
              <li key={l.seq}>
                <Badge tone={l.kind === 'answer' ? 'plain' : 'good'}>
                  {l.kind === 'answer' ? 'AI' : 'decided'}
                </Badge>{' '}
                {l.said}
                <div className="muted small">
                  {[
                    `line ${String(l.seq)}`,
                    when(l.at),
                    l.who,
                    l.model,
                    l.about.length === 0
                      ? null
                      : `from what SAM knows about ${l.about.map((a) => a.name).join(', ')}`,
                  ]
                    .filter((x) => x !== null)
                    .join(' · ')}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

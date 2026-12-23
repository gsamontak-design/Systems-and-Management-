import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** core's CallerCheck and CallerCheckView. */
interface Check {
  id: string;
  by: string | null;
  method: 'email' | 'text' | 'question';
  status: 'waiting' | 'passed' | 'failed';
  triesLeft: number;
  createdAt: string;
}
interface View {
  email: string | null;
  phone: string | null;
  question: string | null;
  checks: Check[];
}

const HOW: Record<Check['method'], string> = {
  email: 'code by email',
  text: 'code by text',
  question: 'their question',
};

/** Before you tell a caller anything: are they who they say they are? */
export function CallerCheckCard({
  contactId,
  ticketId,
  can,
}: {
  contactId: string;
  ticketId?: string;
  can: Can;
}) {
  const data = useLoad<View>(can('callerChecks') ? 'callerChecks' : null, { contactId });
  const [said, setSaid] = useState('');
  const [setting, setSetting] = useState(false);
  const action = useAction();
  if (data.data === null) return data.error === null ? null : <ErrorNote error={data.error} />;
  const { email, phone, question, checks } = data.data;
  const waiting = checks.find((c) => c.status === 'waiting');
  const last = checks.at(0);
  const about = { contactId, ...(ticketId === undefined ? {} : { ticketId }) };
  const start = (op: string, args: Record<string, unknown> = {}) => {
    setSaid('');
    void action.run(() => call(op, { ...about, ...args })).then(data.reload);
  };
  return (
    <Card title="Is it really them?">
      <p className="muted">
        For someone on the phone: send a code to the address you already have and let them read it
        to you. You can not see the code or the answer to their question, only whether it was right.
      </p>
      {can('sendCallerCode') ? (
        <div className="row">
          {email === null ? null : (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                start('sendCallerCode', { method: 'email' });
              }}
            >
              Email a code to {email}
            </button>
          )}
          {phone === null ? null : (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                start('sendCallerCode', { method: 'text' });
              }}
            >
              Text a code to {phone}
            </button>
          )}
          {question === null ? null : (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                start('askCallerQuestion');
              }}
            >
              Ask their question
            </button>
          )}
          {email === null && phone === null && question === null ? (
            <span className="muted">Add an email address or phone number to send a code.</span>
          ) : null}
        </div>
      ) : null}
      {waiting !== undefined && can('answerCallerCheck') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() => call('answerCallerCheck', { id: waiting.id, secretAnswer: said }))
              .then(() => {
                setSaid('');
                data.reload();
              });
          }}
        >
          <Field label={waiting.method === 'question' ? (question ?? 'Answer') : 'Code they read'}>
            <input
              autoComplete="off"
              value={said}
              onChange={(e) => {
                setSaid(e.target.value);
              }}
            />
          </Field>
          <button type="submit" className="primary" disabled={said.trim() === '' || action.busy}>
            Check it
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error} />
      <p role="status">
        {last === undefined ? null : last.status === 'passed' ? (
          <Badge tone="good">Right: it is them</Badge>
        ) : last.status === 'failed' ? (
          <Badge tone="bad">Not confirmed: do not share anything private</Badge>
        ) : (
          <span className="muted">
            {last.triesLeft} {last.triesLeft === 1 ? 'try' : 'tries'} left. The check ends after 10
            minutes.
          </span>
        )}
      </p>
      {checks.length === 0 ? null : (
        <details>
          <summary>Earlier checks</summary>
          <ul className="plain">
            {checks.map((c) => (
              <li key={c.id}>
                {when(c.createdAt)}: {HOW[c.method]},{' '}
                {c.status === 'passed' ? 'right' : c.status === 'failed' ? 'not confirmed' : 'open'}
                {c.by === null ? '' : ` (${c.by})`}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!can('setCallerQuestion') ? null : setting ? (
        <SpecForm
          specs={[
            { key: 'question', label: 'A question the customer chose', required: true },
            { key: 'secretAnswer', label: 'Their answer', type: 'password', required: true },
          ]}
          submit="Save question"
          onCancel={() => {
            setSetting(false);
          }}
          onSubmit={async (v) => {
            await call('setCallerQuestion', { contactId, ...v });
            setSetting(false);
            data.reload();
          }}
        >
          <p className="muted small wide">
            The answer can not be looked up later, by anyone. A code is safer: other people may know
            the answer.
          </p>
        </SpecForm>
      ) : (
        <div className="row">
          <button
            type="button"
            className="link"
            onClick={() => {
              setSetting(true);
            }}
          >
            {question === null ? 'Set a question for when no code can be sent' : 'New question'}
          </button>
          {question === null ? null : (
            <ActionButton
              label="Remove question"
              run={() => call('setCallerQuestion', { contactId, question: null })}
              done={data.reload}
            />
          )}
        </div>
      )}
    </Card>
  );
}

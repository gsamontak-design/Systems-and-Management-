import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { MoneyTabs } from './Money.js';

interface Account {
  id: string;
  payee: string;
  account: string;
  state: 'trusted' | 'waiting' | 'refused';
  before: string | null;
  callNumber: string | null;
  checkedBy: string | null;
  spokeTo: string | null;
  checkedAt: string | null;
}
interface MailWarning {
  id: string;
  from: string;
  subject: string;
  why: string;
  at: string;
  verdict: 'fraud' | 'fine' | null;
  decidedBy: string | null;
}

/** New bank accounts to check by phone, and emails that pretend. */
export function PaymentShield({ can }: { can: (op: string) => boolean }) {
  const { data, error, reload } = useLoad<{ accounts: Account[]; mails: MailWarning[] }>(
    'paymentChecks',
  );
  const waiting = data?.accounts.filter((a) => a.state === 'waiting') ?? [];
  const done = data?.accounts.filter((a) => a.state !== 'waiting') ?? [];
  const open = data?.mails.filter((m) => m.verdict === null) ?? [];
  const looked = data?.mails.filter((m) => m.verdict !== null) ?? [];
  return (
    <>
      <Header title="Payment shield" />
      <MoneyTabs current="payment-shield" can={can} />
      <p>
        Most payment fraud is a real-looking bill with somebody else’s bank account. SAM remembers
        where you pay each supplier, and stops a bill with another account until somebody has called
        them.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="the checks" />
      ) : (
        <>
          {waiting.length === 0 ? (
            <Empty>No new bank accounts to check.</Empty>
          ) : (
            waiting.map((a) => <Check key={a.id} a={a} done={reload} />)
          )}
          <Card title="Emails to be careful with">
            {open.length === 0 ? <p>None now.</p> : null}
            <ul className="list">
              {open.map((m) => (
                <li key={m.id} className="row between">
                  <span>
                    <strong>{m.from}</strong> {m.subject}
                    <div>{m.why}</div>
                    <div className="muted small">{when(m.at)}</div>
                  </span>
                  <span className="row">
                    <ActionButton
                      label="It is fraud"
                      run={() => call('decideMailWarning', { id: m.id, fraud: true })}
                      done={reload}
                    />
                    <ActionButton
                      label="It is fine"
                      run={() => call('decideMailWarning', { id: m.id, fraud: false })}
                      done={reload}
                    />
                  </span>
                </li>
              ))}
            </ul>
            <p className="muted">
              SAM looks for addresses one letter away from ones you know, known names on strange
              addresses, and new bank details. It can miss some, so when money is involved, call.
            </p>
          </Card>
          {done.length + looked.length === 0 ? null : (
            <details>
              <summary>Checked before</summary>
              <ul className="list">
                {done.map((a) => (
                  <li key={a.id}>
                    <Badge tone={a.state === 'trusted' ? 'good' : 'bad'}>
                      {a.state === 'trusted' ? 'right' : 'fraud'}
                    </Badge>{' '}
                    {a.payee}, {a.account}: {a.checkedBy} called {a.callNumber} and spoke to{' '}
                    {a.spokeTo}
                    {a.checkedAt === null ? null : `, ${when(a.checkedAt)}`}
                  </li>
                ))}
                {looked.map((m) => (
                  <li key={m.id}>
                    <Badge tone={m.verdict === 'fine' ? 'good' : 'bad'}>{m.verdict}</Badge> {m.from}
                    : {m.subject} ({m.decidedBy})
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </>
  );
}

function Check({ a, done }: { a: Account; done: () => void }) {
  const [spokeTo, setSpokeTo] = useState('');
  const [number, setNumber] = useState('');
  const { busy, error, run } = useAction();
  const answer = (right: boolean) => () => {
    void run(async () => {
      await call('checkAccount', {
        id: a.id,
        check: { right, spokeTo, ...(a.callNumber === null ? { number } : {}) },
      });
      done();
    });
  };
  const ready = spokeTo.trim().length > 1 && (a.callNumber !== null || number.trim().length > 4);
  return (
    <Card title={`${a.payee}: another bank account`}>
      <p>
        You paid into {a.before ?? 'another account'} until now. This bill says {a.account}.
      </p>
      {a.callNumber === null ? (
        <>
          <p>
            <b>Call them on a number from an old invoice or your own papers.</b> Never use a number
            from the new bill or the email it came with.
          </p>
          <Field label="The number you called">
            <input
              value={number}
              onChange={(e) => {
                setNumber(e.target.value);
              }}
            />
          </Field>
        </>
      ) : (
        <p>
          <b>
            Call them on <a href={`tel:${a.callNumber}`}>{a.callNumber}</a>
          </b>
          , the number you already had, and ask if the account is theirs.
        </p>
      )}
      <Field label="Who did you speak to?">
        <input
          value={spokeTo}
          onChange={(e) => {
            setSpokeTo(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={error} />
      <div className="row">
        <button type="button" className="primary" disabled={busy || !ready} onClick={answer(true)}>
          They say it is right
        </button>
        <button type="button" disabled={busy || !ready} onClick={answer(false)}>
          It is not theirs
        </button>
      </div>
    </Card>
  );
}

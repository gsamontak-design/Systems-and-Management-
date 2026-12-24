import { useEffect, useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Card, Empty, ErrorNote, Loading, useAction, useLoad } from '../ui.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

/** core's PhoneCall. */
export interface PhoneCall {
  id: string;
  contactId: string;
  contactName: string | null;
  status: 'ringing_you' | 'ringing_them' | 'talking' | 'ended';
  outcome: string | null;
  problem: string | null;
  recording: 'none' | 'waiting' | 'saved' | 'removed' | 'missing';
  seconds: number | null;
  costMicros: number | null;
  currency: string | null;
  leftMessage: string | null;
  noteId: string | null;
  startedAt: string;
}
interface CallInfo {
  phone: string | null;
  dial: string | null;
  blocked: string | null;
  choice: { doNotCall: boolean; agreed: { words: string; how: string; at: string } | null };
  twilio: boolean;
  myPhone: string | null;
  records: boolean;
  ongoing: PhoneCall | null;
  calls: PhoneCall[];
  messages: { id: string; name: string; blocked: string | null }[];
}

const OUTCOMES = [
  { value: '', label: 'Choose one' },
  { value: 'connected', label: 'Reached them' },
  { value: 'no answer', label: 'No answer' },
  { value: 'left voicemail', label: 'Left a message' },
  { value: 'busy', label: 'Busy' },
  { value: 'wrong number', label: 'Wrong number' },
];
const GOING: Record<PhoneCall['status'], string> = {
  ringing_you: 'Your own phone is ringing. Pick it up, and SAM calls them.',
  ringing_them: 'Their phone is ringing…',
  talking: 'You are connected.',
  ended: 'The call has ended.',
};

/** 125 as "2 min 5 s". */
export function talkTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return m === 0 ? `${String(seconds)} s` : `${String(m)} min ${String(seconds % 60)} s`;
}

/** What a call cost, from millionths: a minute is often less than a cent. */
export const callCost = (micros: number, currency: string): string =>
  (micros / 1_000_000).toLocaleString(locale(), {
    style: 'currency',
    currency,
    maximumFractionDigits: 4,
  });

/** What came of a call. SAM can't see a call made with someone's own phone, so it asks. */
function ResultForm({
  contactId,
  callId,
  listId,
  onDone,
  onCancel,
}: {
  contactId: string;
  callId?: string | undefined;
  listId?: string | undefined;
  onDone: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <h3>How did the call go?</h3>
      {callId === undefined ? (
        <p className="muted small">
          SAM can’t see calls made with your own phone, so it does not know how long it took or how
          it went.
        </p>
      ) : null}
      <SpecForm
        specs={[
          {
            key: 'outcome',
            label: 'How it went',
            type: 'select',
            required: true,
            options: OUTCOMES,
          },
          { key: 'title', label: 'Next task (optional)', placeholder: 'Send the quote' },
          { key: 'dueAt', label: 'Task due (optional)', type: 'datetime' },
          { key: 'note', label: 'Note of the call (optional)', type: 'textarea' },
        ]}
        submit="Save the call"
        onCancel={onCancel}
        onSubmit={async ({ outcome, note, title, dueAt }) => {
          await call('saveCallResult', {
            result: {
              contactId,
              outcome,
              note,
              callId,
              listId,
              ...(title === undefined ? {} : { task: { title, dueAt } }),
            },
          });
          onDone();
        }}
      />
    </>
  );
}

/** Calling one person: with your own phone, or through the business's Twilio number. */
export function CallPanel({
  contactId,
  can,
  listId,
  onDone,
}: {
  contactId: string;
  can: Can;
  listId?: string;
  onDone: () => void;
}) {
  const info = useLoad<CallInfo>('callInfo', { contactId });
  const { busy, error, run } = useAction();
  /** The form is open; with the id of the Twilio call it is about, if it was one. */
  const [after, setAfter] = useState<{ callId?: string } | null>(null);
  const [placed, setPlaced] = useState<string | null>(null);
  const { reload } = info;
  const going = info.data?.ongoing ?? null;
  const mine = going?.contactId === contactId ? going : null;
  const waits = going !== null;
  useEffect(() => {
    if (!waits) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [waits, reload]);
  const last = info.data?.calls.find((c) => c.id === placed);
  const ended = last?.status === 'ended';
  const spoke = ended && last.outcome !== null;
  useEffect(() => {
    if (spoke && placed !== null) setAfter({ callId: placed });
  }, [spoke, placed]);
  if (info.data === null) {
    return info.error === null ? <Loading what="calling" /> : <ErrorNote error={info.error} />;
  }
  const d = info.data;
  if (d.phone === null) return <Empty>No phone number yet.</Empty>;
  const finish = () => {
    setAfter(null);
    setPlaced(null);
    reload();
    onDone();
  };
  return (
    <>
      <ErrorNote error={error ?? info.error} />
      {d.blocked !== null ? (
        <p className="notice">{d.blocked}.</p>
      ) : going === null ? (
        <>
          <div className="row">
            {can('saveCallResult') ? (
              <a
                className="button primary"
                href={`tel:${(d.dial ?? '').replace(/[^+0-9]/g, '')}`}
                onClick={() => {
                  setAfter({});
                }}
              >
                Call with my iPhone
              </a>
            ) : null}
            {d.twilio && can('startCall') ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    const c = await call<PhoneCall>('startCall', { contactId });
                    setAfter(null);
                    setPlaced(c.id);
                  }).then(reload);
                }}
              >
                Call from the business number
              </button>
            ) : null}
            <span>{d.phone}</span>
          </div>
          <p className="muted small">
            Free: opens the app for calls on this Mac, which uses your iPhone.
            {d.twilio
              ? ` From the business number: Twilio rings your own phone first (${d.myPhone ?? 'add it under Calls > Set up'}) and charges for the call.${d.records ? ' Both of you hear that it is recorded, before the recording starts.' : ''}`
              : ''}
          </p>
        </>
      ) : null}
      {going !== null && mine === null ? (
        <p className="notice">You have a call going on with {going.contactName ?? 'someone'}.</p>
      ) : null}
      {mine === null ? null : (
        <>
          <p className="notice" role="status">
            {GOING[mine.status]}
          </p>
          <div className="row">
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                void run(() => call('hangUp', { id: mine.id })).then(reload);
              }}
            >
              Hang up
            </button>
          </div>
          {mine.status === 'talking' && mine.leftMessage === null && d.messages.length > 0 ? (
            <>
              <h3>Did a voicemail answer?</h3>
              <p className="muted small">
                Wait for its tone, then leave a message with one click. Your own line is free again
                at once.
              </p>
              <ul className="list">
                {d.messages.map((m) => (
                  <li key={m.id} className="row between">
                    {m.name}
                    {m.blocked === null ? (
                      <ActionButton
                        label={`Leave “${m.name}”`}
                        run={() => call('leaveVoicemail', { id: mine.id, message: m.id })}
                        done={reload}
                      />
                    ) : (
                      <span className="muted small">{m.blocked}</span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      )}
      {ended && last.problem !== null ? <p className="notice">{last.problem}</p> : null}
      {after === null ? null : (
        <ResultForm
          key={after.callId ?? 'own'}
          contactId={contactId}
          callId={after.callId}
          listId={listId}
          onDone={finish}
          onCancel={() => {
            setAfter(null);
            setPlaced(null);
          }}
        />
      )}
      {can('saveCallChoice') ? (
        <Choices key={JSON.stringify(d.choice)} info={d} contactId={contactId} saved={reload} />
      ) : null}
    </>
  );
}

/** What this person said about being called. */
function Choices({
  info,
  contactId,
  saved,
}: {
  info: CallInfo;
  contactId: string;
  saved: () => void;
}) {
  const { doNotCall, agreed } = info.choice;
  const [no, setNo] = useState(doNotCall);
  const { busy, error, run } = useAction();
  const save = (choice: object) => run(() => call('saveCallChoice', { contactId, choice }));
  return (
    <details>
      <summary>What they said about calls</summary>
      <ErrorNote error={error} />
      <label className="check">
        <input
          type="checkbox"
          checked={no}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.checked;
            setNo(next);
            void save({ doNotCall: next }).then((ok) => {
              if (ok) saved();
              else setNo(!next);
            });
          }}
        />
        They asked not to be called
      </label>
      {agreed === null ? (
        <>
          <p className="muted small">
            Did they agree to messages with a computer’s voice, or to offers by voicemail? Without
            their words here, SAM does not leave those.
          </p>
          <SpecForm
            specs={[
              { key: 'words', label: 'What they agreed to', required: true },
              { key: 'how', label: 'How they told you', required: true },
            ]}
            submit="Save their agreement"
            onSubmit={async (v) => {
              await call('saveCallChoice', { contactId, choice: { agreed: v } });
              saved();
            }}
          />
        </>
      ) : (
        <div className="row between">
          <span>
            Agreed on {when(agreed.at)}, {agreed.how}: “{agreed.words}”
          </span>
          <ActionButton
            label="They took it back"
            run={() => call('saveCallChoice', { contactId, choice: { agreed: null } })}
            done={saved}
          />
        </div>
      )}
    </details>
  );
}

export function CallCard(props: { contactId: string; can: Can; onDone: () => void }) {
  return (
    <Card title="Call">
      <CallPanel {...props} />
    </Card>
  );
}

/** Whose name to type for a missed call, and its number. */
export function AddMissed({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  return (
    <SpecForm
      specs={[
        { key: 'phone', label: 'Number that called', required: true, placeholder: '020 7946 0000' },
        { key: 'name', label: 'Name (optional)' },
        { key: 'at', label: 'When (empty means just now)', type: 'datetime' },
        { key: 'note', label: 'What you know about it (optional)' },
      ]}
      submit="Add to the list"
      onCancel={onCancel}
      onSubmit={async (v) => {
        await call('addMissedCall', { call: v });
        onDone();
      }}
    />
  );
}

/** Counts from the text of a call; no marks for anyone. */
export function TalkNumbers({ noteId }: { noteId: string }) {
  const { data: n, error } = useLoad<{
    words: number;
    questions: number;
    topics: { topic: string; count: number }[];
    ourSeconds: number | null;
    theirSeconds: number | null;
  } | null>('callNumbers', { noteId });
  if (error !== null) return <ErrorNote error={error} />;
  if (n === null) return null;
  return (
    <Card title="In numbers">
      <dl className="details">
        <dt>You spoke</dt>
        <dd>{n.ourSeconds === null ? 'Not known' : talkTime(n.ourSeconds)}</dd>
        <dt>They spoke</dt>
        <dd>{n.theirSeconds === null ? 'Not known' : talkTime(n.theirSeconds)}</dd>
        <dt>Questions in the text</dt>
        <dd>{n.questions}</dd>
        <dt>Words</dt>
        <dd>{n.words}</dd>
        {n.topics.map((t) => (
          <TopicRow key={t.topic} {...t} />
        ))}
      </dl>
      {n.ourSeconds === null ? (
        <p className="muted small">
          How long each side spoke is only known for calls recorded through your Twilio number.
        </p>
      ) : null}
    </Card>
  );
}
function TopicRow({ topic, count }: { topic: string; count: number }) {
  return (
    <>
      <dt>“{topic}”</dt>
      <dd>
        {count} {count === 1 ? 'time' : 'times'}
      </dd>
    </>
  );
}

import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** core's PhoneSettings. */
interface Settings {
  country: string | null;
  callBackMinutes: number;
  hours: { from: string; until: string };
  restDays: number;
  topics: string[];
  senders: { address: string; before: string | null }[];
  twilio: {
    number: string;
    numberSid: string;
    dailyLimit: number;
    record: boolean;
    notice: string;
    keepSound: boolean;
    removeAtTwilio: boolean;
    watchMissed: boolean;
    text: { on: boolean; words: string; from: string; until: string };
  } | null;
}
interface PhoneView {
  settings: Settings;
  /** The Twilio account for texts is connected. */
  texts: boolean;
  myPhone: string | null;
  today: number;
  countries: { id: string; name: string; code: string }[];
  standard: { notice: string; text: string };
}
interface VoiceMessage {
  id: string;
  name: string;
  kind: 'typed' | 'recorded';
  words: string | null;
  marketing: boolean;
  ready: boolean;
}

/** How the business phones: the free ways first, then what its own Twilio account adds. */
export function CallSetup({ can }: { can: Can }) {
  const view = useLoad<PhoneView>('phone');
  if (view.data === null) {
    return view.error === null ? <Loading what="settings" /> : <ErrorNote error={view.error} />;
  }
  const d = view.data;
  const edit = can('savePhone');
  return (
    <>
      <Card title="Free: call with your own iPhone">
        <p>
          Press “Call with my iPhone” next to a number. The app for calls on this Mac opens and
          calls through your iPhone. Nothing to set up in SAM and no account.
        </p>
        <p className="muted">
          If nothing happens: on the iPhone open Settings, find the part about calls on other
          devices and allow this Mac, and sign in to FaceTime on the Mac with the same Apple
          Account. SAM can’t see how long such a call took or how it went, so it asks you
          afterwards.
        </p>
        {edit ? <Basics d={d} saved={view.reload} /> : null}
      </Card>
      {edit ? <Notices d={d} saved={view.reload} /> : null}
      <Twilio d={d} can={can} saved={view.reload} />
    </>
  );
}

function Basics({ d, saved }: { d: PhoneView; saved: () => void }) {
  const s = d.settings;
  const [ok, setOk] = useState(false);
  return (
    <>
      <SpecForm
        initial={{
          country: s.country ?? '',
          callBackMinutes: String(s.callBackMinutes),
          from: s.hours.from,
          until: s.hours.until,
          restDays: String(s.restDays),
          topics: s.topics.join(', '),
        }}
        specs={[
          {
            key: 'country',
            label: 'Numbers without a country code are from',
            type: 'select',
            options: d.countries.map((c) => ({ value: c.id, label: `${c.name} (${c.code})` })),
          },
          {
            key: 'callBackMinutes',
            label: 'Call back within (working minutes)',
            type: 'number',
            required: true,
          },
          { key: 'from', label: 'Call lists: not before', placeholder: '09:00', required: true },
          { key: 'until', label: 'Call lists: not after', placeholder: '18:00', required: true },
          {
            key: 'restDays',
            label: 'Days before a list calls someone again',
            type: 'number',
            required: true,
          },
          {
            key: 'topics',
            label: 'Words to count in calls, with commas between',
            placeholder: 'price, delivery',
          },
        ]}
        submit="Save"
        onSubmit={async (v) => {
          setOk(false);
          await call('savePhone', {
            settings: {
              country: v.country ?? null,
              callBackMinutes: v.callBackMinutes,
              restDays: v.restDays,
              hours: { from: v.from, until: v.until },
              topics: (typeof v.topics === 'string' ? v.topics : '')
                .split(',')
                .map((t) => t.trim())
                .filter((t) => t !== ''),
            },
          });
          setOk(true);
          saved();
        }}
      />
      {ok ? <p role="status">Saved.</p> : null}
    </>
  );
}

/** Emails of the phone company about missed calls. */
function Notices({ d, saved }: { d: PhoneView; saved: () => void }) {
  const [address, setAddress] = useState('');
  const [example, setExample] = useState('');
  const [found, setFound] = useState<{ written: string; before: string }[] | null>(null);
  const [pick, setPick] = useState('0');
  const { busy, error, run } = useAction();
  return (
    <Card title="Free: missed calls from your phone company’s emails">
      <p>
        Many phone companies and voicemail services can email you about a missed call or a
        voicemail. Switch that on with them, for a mailbox that SAM reads. Each such email then
        becomes a call to return. A voicemail that comes with it is written down on this Mac.
      </p>
      <ul className="list">
        {d.settings.senders.map((s) => (
          <li key={s.address} className="row between">
            <span>{s.address}</span>
            <ActionButton
              label="Stop"
              run={() => call('removeMissedSender', { address: s.address })}
              done={saved}
            />
          </li>
        ))}
      </ul>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            if (found === null) {
              const all = await call<{ written: string; before: string }[]>('numbersInExample', {
                text: example,
              });
              if (all.length === 0) {
                throw new Error(
                  'SAM found no phone number in that email. Choose your country above and save, then paste the whole email.',
                );
              }
              setFound(all);
              return;
            }
            const before = found[Number(pick)]?.before;
            await call('saveMissedSender', { address, ...(before ? { before } : {}) });
            setFound(null);
            setAddress('');
            setExample('');
            setPick('0');
            saved();
          });
        }}
      >
        <Field label="Address the emails come from">
          <input
            type="email"
            required
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
            }}
          />
        </Field>
        <div className="wide">
          <Field label="Paste one of these emails, its subject too">
            <textarea
              required
              rows={5}
              value={example}
              onChange={(e) => {
                setExample(e.target.value);
                setFound(null);
              }}
            />
          </Field>
        </div>
        {found === null ? null : (
          <fieldset className="wide">
            <legend>Which one is the number of the person who called?</legend>
            {found.map((f, i) => (
              <label className="check" key={`${f.before}-${String(i)}`}>
                <input
                  type="radio"
                  name="caller"
                  checked={pick === String(i)}
                  onChange={() => {
                    setPick(String(i));
                  }}
                />
                {f.written}
              </label>
            ))}
          </fieldset>
        )}
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            {found === null ? 'Find the number' : 'Use these emails'}
          </button>
        </div>
      </form>
    </Card>
  );
}

function Twilio({ d, can, saved }: { d: PhoneView; can: Can; saved: () => void }) {
  const t = d.settings.twilio;
  const edit = can('savePhone');
  return (
    <Card
      title="Paid extra: your own Twilio number"
      actions={t === null ? <Badge>off</Badge> : <Badge tone="good">on</Badge>}
    >
      <p>Everything above works without this. Only a Twilio number adds:</p>
      <ul>
        <li>
          calls that show your business number, with their length and cost saved by themselves
        </li>
        <li>recording a call, after both sides hear that it is recorded</li>
        <li>a phone menu that greets callers, rings your team and takes messages</li>
        <li>missed calls that list themselves, and a polite text back by itself</li>
        <li>leaving a ready message when a voicemail answers</li>
      </ul>
      <p className="muted">
        Twilio is a separate company. It charges you for the number, each minute, recordings and
        texts, and its prices can change. See them on Twilio’s own pages first.
      </p>
      {!d.texts ? (
        <ol>
          <li>Make an account at Twilio, and get a phone number there that can take calls.</li>
          <li>
            Connect the account under <a href="#/settings">Settings</a>, in the part for text
            messages. The same account is used for calls.
          </li>
          <li>Come back here and choose the number.</li>
        </ol>
      ) : edit ? (
        <NumberChoice t={t} saved={saved} />
      ) : null}
      {t === null ? null : (
        <>
          <MyPhone key={d.myPhone} d={d} saved={saved} />
          {edit ? <TwilioForm key={t.number} t={t} d={d} saved={saved} /> : null}
          {can('voiceMessages') ? <Messages can={can} /> : null}
        </>
      )}
    </Card>
  );
}

function NumberChoice({ t, saved }: { t: Settings['twilio']; saved: () => void }) {
  const [numbers, setNumbers] = useState<{ sid: string; number: string; name: string }[] | null>(
    null,
  );
  const [sid, setSid] = useState('');
  const { busy, error, run } = useAction();
  return (
    <>
      <ErrorNote error={error} />
      <div className="row">
        <span>{t === null ? 'No number chosen yet.' : `Your number: ${t.number}`}</span>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              const all =
                await call<{ sid: string; number: string; name: string }[]>('phoneNumbers');
              if (all.length === 0) {
                throw new Error('Your Twilio account has no number that can take calls yet.');
              }
              setNumbers(all);
              setSid(all[0]?.sid ?? '');
            });
          }}
        >
          {t === null ? 'Choose the number' : 'Choose another number'}
        </button>
        {t === null ? null : (
          <ActionButton
            label="Stop calling through Twilio"
            confirm="Stop calling through Twilio? If a phone menu is in use, first put the old setting back under Phone menu."
            run={() => call('savePhone', { settings: { twilio: null } })}
            done={saved}
          />
        )}
      </div>
      {numbers === null ? null : (
        <div className="row">
          <Field label="Business number">
            <select
              value={sid}
              onChange={(e) => {
                setSid(e.target.value);
              }}
            >
              {numbers.map((n) => (
                <option key={n.sid} value={n.sid}>
                  {n.name === '' || n.name === n.number ? n.number : `${n.number} (${n.name})`}
                </option>
              ))}
            </select>
          </Field>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              const n = numbers.find((x) => x.sid === sid);
              void run(() =>
                call('savePhone', {
                  settings: { twilio: { number: n?.number, numberSid: n?.sid } },
                }),
              ).then((ok) => {
                if (!ok) return;
                setNumbers(null);
                saved();
              });
            }}
          >
            Use this number
          </button>
        </div>
      )}
    </>
  );
}

function MyPhone({ d, saved }: { d: PhoneView; saved: () => void }) {
  return (
    <>
      <h3>Your own phone</h3>
      <p className="muted">
        Twilio rings this phone first, and then the person you call. Everyone on your team adds
        their own.
      </p>
      <SpecForm
        initial={{ phone: d.myPhone ?? '' }}
        specs={[{ key: 'phone', label: 'Number of your own phone', placeholder: '07700 900123' }]}
        submit="Save my number"
        onSubmit={async (v) => {
          await call('saveMyPhone', v);
          saved();
        }}
      />
    </>
  );
}

function TwilioForm({
  t,
  d,
  saved,
}: {
  t: NonNullable<Settings['twilio']>;
  d: PhoneView;
  saved: () => void;
}) {
  const [ok, setOk] = useState(false);
  return (
    <>
      <h3>What it does</h3>
      <SpecForm
        initial={{
          dailyLimit: String(t.dailyLimit),
          record: t.record,
          notice: t.notice,
          keepSound: t.keepSound,
          removeAtTwilio: t.removeAtTwilio,
          watchMissed: t.watchMissed,
          textOn: t.text.on,
          words: t.text.words,
          from: t.text.from,
          until: t.text.until,
        }}
        specs={[
          {
            key: 'dailyLimit',
            label: `Most calls in a day (${String(d.today)} today)`,
            type: 'number',
            required: true,
          },
          { key: 'record', label: 'Record calls that SAM places', type: 'checkbox' },
          {
            key: 'notice',
            label: 'Both sides hear this before the recording starts',
            type: 'textarea',
            required: true,
          },
          {
            key: 'keepSound',
            label: 'Keep recordings on this Mac after they are written down',
            type: 'checkbox',
          },
          {
            key: 'removeAtTwilio',
            label: 'Delete recordings at Twilio once they are here',
            type: 'checkbox',
          },
          { key: 'watchMissed', label: 'List missed calls to this number', type: 'checkbox' },
          {
            key: 'textOn',
            label: 'Send one text back after a missed call',
            type: 'checkbox',
          },
          { key: 'words', label: 'Words of that text', type: 'textarea', required: true },
          { key: 'from', label: 'Text back: not before', required: true },
          { key: 'until', label: 'Text back: not after', required: true },
        ]}
        submit="Save calls through Twilio"
        onSubmit={async (v) => {
          setOk(false);
          await call('savePhone', {
            settings: {
              twilio: {
                dailyLimit: v.dailyLimit,
                record: v.record,
                notice: v.notice,
                keepSound: v.keepSound,
                removeAtTwilio: v.removeAtTwilio,
                watchMissed: v.watchMissed,
                text: { on: v.textOn, words: v.words, from: v.from, until: v.until },
              },
            },
          });
          setOk(true);
          saved();
        }}
      >
        <p className="muted small wide">
          In many places a call may only be recorded when everybody in it knows or agrees. Check the
          rules where you and your customers are. The text goes out at most once a day to a number,
          and never to someone who said stop or asked not to be called.
        </p>
      </SpecForm>
      {ok ? <p role="status">Saved.</p> : null}
    </>
  );
}

/** Messages to leave with one click when a voicemail answers. */
function Messages({ can }: { can: Can }) {
  const list = useLoad<VoiceMessage[]>('voiceMessages');
  const [how, setHow] = useState<'recorded' | 'typed' | null>(null);
  return (
    <>
      <h3>Messages to leave on a voicemail</h3>
      <p className="muted">
        For a call you made yourself, one person at a time. Your own voice is for everyone. A
        computer’s voice, or a message that advertises, is only left when the person’s agreement is
        saved with their contact.
      </p>
      <ErrorNote error={list.error} />
      {list.data?.length === 0 ? <Empty>No messages yet.</Empty> : null}
      <ul className="list">
        {(list.data ?? []).map((m) => (
          <li key={m.id} className="row between">
            <span>
              {m.name} <Badge>{m.kind === 'typed' ? 'computer’s voice' : 'your own voice'}</Badge>
              {m.marketing ? <Badge>advertises</Badge> : null}
              {m.ready ? null : <Badge tone="warn">waiting for the recording</Badge>}
              {m.words === null ? null : <span className="muted small"> {m.words}</span>}
            </span>
            {can('deleteVoiceMessage') ? (
              <ActionButton
                label="Delete"
                confirm={`Delete the message “${m.name}”?`}
                run={() => call('deleteVoiceMessage', { id: m.id })}
                done={list.reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {!can('addVoiceMessage') ? null : how === null ? (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setHow('recorded');
            }}
          >
            Speak a message
          </button>
          <button
            type="button"
            onClick={() => {
              setHow('typed');
            }}
          >
            Type a message
          </button>
        </div>
      ) : (
        <SpecForm
          key={how}
          initial={{ marketing: false }}
          specs={[
            { key: 'name', label: 'Name of the message', required: true },
            ...(how === 'typed'
              ? [
                  {
                    key: 'words',
                    label: 'Words the computer’s voice says',
                    type: 'textarea' as const,
                    required: true,
                  },
                ]
              : []),
            { key: 'marketing', label: 'It advertises something', type: 'checkbox' },
          ]}
          submit={how === 'typed' ? 'Save message' : 'Ring my phone to record it'}
          onCancel={() => {
            setHow(null);
          }}
          onSubmit={async (message) => {
            await call('addVoiceMessage', { message });
            setHow(null);
            list.reload();
          }}
        />
      )}
      <button type="button" className="link" onClick={list.reload}>
        Look again
      </button>
    </>
  );
}

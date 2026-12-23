import { useEffect, useState } from 'react';
import { ago, call, practising, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { SampleOffer } from './Start.js';

type Can = (op: string) => boolean;

interface Away {
  folder: string;
  every: 'day' | 'week';
  locked: boolean;
  lastGoodAt: string | null;
  lastError: string | null;
  missing: boolean;
  old: boolean;
  sameDisk: boolean;
}
interface Place {
  label: string;
  folder: string;
}

/** Picks a drive or synced folder SAM found, or takes the address of another one. */
function FolderPicker({ value, onChange }: { value: string; onChange: (folder: string) => void }) {
  const places = useLoad<Place[]>('awayPlaces');
  const known = places.data ?? [];
  const [other, setOther] = useState(false);
  const typed = other || (value !== '' && !known.some((p) => p.folder === value));
  return (
    <>
      <Field label="Where the copies are">
        <select
          value={typed ? 'other' : value}
          onChange={(e) => {
            const own = e.target.value === 'other';
            setOther(own);
            onChange(own ? '' : e.target.value);
          }}
        >
          <option value="" disabled>
            Choose a drive or folder
          </option>
          {known.map((p) => (
            <option key={p.folder} value={p.folder}>
              {p.label}
            </option>
          ))}
          <option value="other">Another folder</option>
        </select>
      </Field>
      {typed ? (
        <Field label="Folder address">
          <input
            value={value}
            placeholder="/Volumes/My drive/Backups"
            onChange={(e) => {
              onChange(e.target.value);
            }}
          />
        </Field>
      ) : null}
      <ErrorNote error={places.error} />
    </>
  );
}

function AwayCard({ canChange }: { canChange: boolean }) {
  const loaded = useLoad<Away | null>('awayBackup');
  const [editing, setEditing] = useState(false);
  const [folder, setFolder] = useState('');
  const [every, setEvery] = useState<'day' | 'week'>('day');
  const [lock, setLock] = useState(false);
  const [phrase, setPhrase] = useState('');
  const [again, setAgain] = useState('');
  const { busy, error, run, setError } = useAction();
  const s = loaded.data;
  useEffect(() => {
    if (s === null) return;
    setFolder(s.folder);
    setEvery(s.every);
    setLock(s.locked);
  }, [s]);
  return (
    <Card title="Safe copy in another place">
      <p className="muted">
        The daily backups are on this computer. If it breaks or is stolen they are gone too, so keep
        a second copy on an external drive or in a synced folder. SAM opens every new copy to check
        it can really be put back.
      </p>
      <ErrorNote error={loaded.error} />
      {s === null ? (
        <p>No copies are kept in another place yet.</p>
      ) : (
        <>
          <p role="status">
            {s.missing ? (
              <Badge tone="bad">drive or folder missing</Badge>
            ) : s.old ? (
              <Badge tone="bad">out of date</Badge>
            ) : (
              <Badge tone="good">up to date and checked</Badge>
            )}{' '}
            {s.lastGoodAt === null
              ? 'No good copy yet.'
              : `Last good copy ${ago(s.lastGoodAt)} (${when(s.lastGoodAt)}).`}{' '}
            Every {s.every}, to {s.folder}
            {s.locked ? ', locked with your passphrase' : ', not locked'}.
          </p>
          {s.lastError === null ? null : <ErrorNote error={`Last try: ${s.lastError}`} />}
          {s.sameDisk ? (
            <p className="error">
              This folder is on the same disk as SAM, so it does not help if that disk breaks.
            </p>
          ) : null}
        </>
      )}
      {!canChange ? <p className="muted">Only the owner can change this.</p> : null}
      {canChange && (s === null || editing) ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (lock && phrase !== again) {
              setError('The two passphrases are not the same');
              return;
            }
            void run(async () => {
              await call('saveAwayBackup', {
                copy: {
                  folder,
                  every,
                  // Left empty while one is saved: it stays as it is.
                  ...(lock ? (phrase === '' ? {} : { passphrase: phrase }) : { passphrase: null }),
                },
              });
              setEditing(false);
              setPhrase('');
              setAgain('');
              await call('copyAwayNow');
            }).then(loaded.reload);
          }}
        >
          <FolderPicker value={folder} onChange={setFolder} />
          <Field label="How often">
            <select
              value={every}
              onChange={(e) => {
                setEvery(e.target.value === 'week' ? 'week' : 'day');
              }}
            >
              <option value="day">Every day</option>
              <option value="week">Every week</option>
            </select>
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={lock}
              onChange={(e) => {
                setLock(e.target.checked);
              }}
            />
            Lock the copies with a passphrase
          </label>
          {lock ? (
            <>
              <p className="muted small">
                Without it nobody can open the copies, not even you. Write it down and keep it
                somewhere safe, away from this computer.
                {s?.locked === true ? ' Leave it empty to keep the one you have.' : ''}
              </p>
              <Field label="Passphrase">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={phrase}
                  onChange={(e) => {
                    setPhrase(e.target.value);
                  }}
                />
              </Field>
              <Field label="Passphrase again">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={again}
                  onChange={(e) => {
                    setAgain(e.target.value);
                  }}
                />
              </Field>
            </>
          ) : null}
          <div className="row">
            <button type="submit" className="primary" disabled={busy || folder.trim() === ''}>
              {busy ? 'Copying and checking…' : 'Save and copy now'}
            </button>
            {editing ? (
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : null}
      <ErrorNote error={error} />
      {canChange && s !== null && !editing ? (
        <div className="row">
          <ActionButton label="Copy now" run={() => call('copyAwayNow')} done={loaded.reload} />
          <button
            type="button"
            onClick={() => {
              setEditing(true);
            }}
          >
            Change
          </button>
          <ActionButton
            label="Stop these copies"
            confirm="Stop making copies in another place? The copies already there stay."
            run={() => call('saveAwayBackup', { copy: null })}
            done={loaded.reload}
          />
        </div>
      ) : null}
    </Card>
  );
}

interface AwayCopy {
  name: string;
  madeAt: string;
  sizeBytes: number;
  locked: boolean;
}

function BringBackCard() {
  const [folder, setFolder] = useState('');
  const [copies, setCopies] = useState<AwayCopy[] | null>(null);
  const [phrase, setPhrase] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Bring back a safe copy">
      <p className="muted">
        For a new computer, or when something went badly wrong. SAM checks the copy first. Your data
        is replaced the next time SAM starts, after a backup of what is there now.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setNote(null);
          setCopies(null);
          void run(async () => {
            setCopies(await call<AwayCopy[]>('awayCopies', { folder }));
          });
        }}
      >
        <FolderPicker value={folder} onChange={setFolder} />
        <button type="submit" disabled={busy || folder.trim() === ''}>
          Look for copies
        </button>
      </form>
      <ErrorNote error={error} />
      {note === null ? null : <p role="status">{note}</p>}
      {copies?.length === 0 ? <Empty>There are no copies in that folder.</Empty> : null}
      {copies?.some((c) => c.locked) === true ? (
        <Field label="Passphrase of the copy">
          <input
            type="password"
            autoComplete="off"
            value={phrase}
            onChange={(e) => {
              setPhrase(e.target.value);
            }}
          />
        </Field>
      ) : null}
      <ul className="list">
        {copies?.map((c) => (
          <li key={c.name} className="row between">
            <span>
              {when(c.madeAt)}{' '}
              <span className="muted small">
                {(c.sizeBytes / 1_048_576).toFixed(1)} MB{c.locked ? ', locked' : ''}
              </span>
            </span>
            <button
              type="button"
              disabled={busy}
              aria-label={`Bring back the copy from ${when(c.madeAt)}`}
              onClick={() => {
                if (
                  !window.confirm(
                    `Put back all your data as it was on ${when(c.madeAt)}? Anything added since then will be replaced (your current data is backed up first).`,
                  )
                )
                  return;
                setNote(null);
                void run(async () => {
                  const r = await call<{ message: string }>('bringBackCopy', {
                    folder,
                    name: c.name,
                    ...(c.locked ? { passphrase: phrase } : {}),
                  });
                  setNote(r.message);
                });
              }}
            >
              Bring back
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const KINDS = {
  visits: ['Website visits', 'visits'],
  emails: ['Records of email opens and clicks', 'opens and clicks'],
  runs: ['Finished automation runs', 'runs'],
  chats: ['Closed website chats', 'chats'],
  tickets: ['Closed support tickets', 'tickets'],
  people: ['People who never bought and went quiet', 'people'],
} as const;
type Kind = keyof typeof KINDS;
type Rules = Record<Kind, number | null>;
const KEYS = Object.keys(KINDS) as Kind[];
const MONTHS = [3, 6, 12, 24, 36, 60, 84];
const monthsText = (n: number) =>
  n % 12 === 0 ? `${String(n / 12)} ${n === 12 ? 'year' : 'years'}` : `${String(n)} months`;

function RetentionCard() {
  const loaded = useLoad<{ rules: Rules; lastRunOn: string | null }>('retention');
  const [rules, setRules] = useState<Rules | null>(null);
  const [counts, setCounts] = useState<Record<Kind, number> | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => {
    if (loaded.data !== null) setRules(loaded.data.rules);
  }, [loaded.data]);
  if (rules === null) return <ErrorNote error={loaded.error} />;
  const off = KEYS.every((k) => rules[k] === null);
  const save = () =>
    void run(async () => {
      await call('saveRetention', { rules });
      setCounts(null);
      setNote(
        off
          ? 'Saved. Nothing is deleted by age.'
          : 'Saved. SAM tidies up once a day, and makes a backup first.',
      );
      loaded.reload();
    });
  return (
    <Card title="Delete old data">
      <p className="muted">
        Off until you choose. SAM then deletes what is older, once a day, after making a backup, and
        writes it in Activity. Quotes, invoices, payments and anyone they belong to are never
        deleted. Older backups still hold what was deleted until they are replaced.
      </p>
      <div className="form-grid">
        {KEYS.map((k) => (
          <Field key={k} label={KINDS[k][0]}>
            <select
              value={rules[k] ?? ''}
              onChange={(e) => {
                setCounts(null);
                setNote(null);
                setRules({ ...rules, [k]: e.target.value === '' ? null : Number(e.target.value) });
              }}
            >
              <option value="">Keep for ever</option>
              {[...new Set([...MONTHS, ...(rules[k] === null ? [] : [rules[k]])])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    Keep for {monthsText(n)}
                  </option>
                ))}
            </select>
          </Field>
        ))}
      </div>
      <ErrorNote error={error} />
      {note === null ? null : <p role="status">{note}</p>}
      {counts === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (off) {
              save();
              return;
            }
            void run(async () => {
              setCounts(await call('previewRetention', { rules }));
            });
          }}
        >
          {off ? 'Save' : 'See what would be deleted'}
        </button>
      ) : (
        <div role="status">
          <p>With these rules SAM would now delete:</p>
          <ul>
            {KEYS.filter((k) => rules[k] !== null).map((k) => (
              <li key={k}>
                {String(counts[k])} {KINDS[k][1]}
              </li>
            ))}
          </ul>
          <div className="row">
            <button type="button" className="danger" disabled={busy} onClick={save}>
              Turn these rules on
            </button>
            <button
              type="button"
              onClick={() => {
                setCounts(null);
              }}
            >
              Go back
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

function PracticeCard() {
  const copy = useLoad<{ startedAt: string } | null>('practice');
  return (
    <Card title="Practice copy">
      <p className="muted">
        A copy of your SAM to try things in: change, delete and send as you like. Nothing in it is
        really sent, charged or connected, and your real SAM does not change.
      </p>
      <ErrorNote error={copy.error} />
      <div className="row">
        {copy.data === null ? (
          <ActionButton
            label="Make a practice copy"
            primary
            run={() => call('startPractice')}
            done={() => {
              window.location.assign('/practice/#/home');
            }}
          />
        ) : (
          <>
            <a className="button primary" href="/practice/#/home">
              Open the practice copy
            </a>
            <ActionButton
              label="Throw it away"
              confirm="Throw the practice copy away? Everything you did in it is deleted. Your real SAM is not touched."
              run={() => call('endPractice')}
              done={copy.reload}
            />
            <span className="muted small">Made {ago(copy.data.startedAt)}</span>
          </>
        )}
      </div>
    </Card>
  );
}

/** Safe copies, rules for old data, and the practice copy. */
export function SafeCopies({ can }: { can: Can }) {
  return (
    <>
      <Header title="Copies and old data" />
      <SettingsTabs current="copies" can={can} />
      {practising ? (
        <p className="muted">
          This is the practice copy. Safe copies and old data are looked after in the real SAM.
        </p>
      ) : (
        <>
          <AwayCard canChange={can('saveAwayBackup')} />
          {can('bringBackCopy') ? <BringBackCard /> : null}
          {can('retention') ? <RetentionCard /> : null}
          {can('startPractice') ? <PracticeCard /> : null}
          {can('addSampleData') ? <SampleOffer /> : null}
        </>
      )}
    </>
  );
}

/** On every screen of the practice copy, so nobody takes it for the real one. */
export function PracticeBanner() {
  if (!practising) return null;
  return (
    <p className="practice-banner" role="status">
      <strong>Practice copy.</strong> Nothing here is sent, charged or connected, and your real SAM
      does not change. <a href="/#/copies">Back to the real SAM</a>
    </p>
  );
}

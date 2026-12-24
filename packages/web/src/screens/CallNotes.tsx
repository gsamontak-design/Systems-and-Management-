import { useEffect, useState } from 'react';
import { call, downloadFrom, when } from '../api.js';
import { Card, Empty, ErrorNote, Field, go, Header, Loading, useAction, useLoad } from '../ui.js';
import { TalkNumbers } from './CallCard.js';
import { ContactTabs } from './ContactTools.js';
import { Recorder, type Recording } from './Recorder.js';
import { base64, size } from './RecordCards.js';
import { RecordPicker, RECORD_PATHS, type RecordType } from './RecordPicker.js';
import { RecordSuggestions, SuggestionList, type SuggestedChange } from './Suggestions.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;
type Kind = 'call' | 'meeting' | 'visit';

/** core's CallNote. */
interface CallNote {
  id: string;
  kind: Kind;
  title: string;
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
  contactName: string | null;
  companyName: string | null;
  dealName: string | null;
  transcript: string | null;
  summary: string | null;
  warning: string | null;
  sound: { name: string; sizeBytes: number; keep: boolean } | null;
  happenedAt: string;
  createdByName: string | null;
}
interface NoteView {
  note: CallNote;
  step: 'writing' | 'reading' | null;
  problem: string | null;
  suggestions: SuggestedChange[];
}
/** core's SpeechStatus. */
interface Speech {
  ready: boolean;
  problem: string | null;
  languages: { id: string; installed: boolean }[];
  best: string | null;
}

const KINDS: Record<Kind, string> = { call: 'Call', meeting: 'Meeting', visit: 'Visit' };
const TYPES: RecordType[] = ['contact', 'company', 'deal'];
const MAX_BYTES = 45 * 1024 * 1024;

/** "en_GB" as "British English". */
function languageName(id: string): string {
  try {
    return new Intl.DisplayNames(locale(), { type: 'language' }).of(id.replace('_', '-')) ?? id;
  } catch {
    return id;
  }
}

/** Calls, meetings and visits: record, choose a recording or type; then see what SAM makes of it. */
export function CallNotes({ can, about }: { can: Can; about?: string | undefined }) {
  // "new-contact-<id>": opened from a record's page.
  const [, type, recordId] = /^new-(contact|company|deal)-(.+)$/.exec(about ?? '') ?? [];
  const list = useLoad<CallNote[]>('callNotes');
  return (
    <>
      <Header title="Call notes" />
      <ContactTabs current="call-notes" can={can} />
      <p className="muted">
        Record a call, a meeting or your own words after a visit, or type them. This computer turns
        it into text, a summary, tasks and changes for you to approve. Nothing is sent anywhere.
      </p>
      {can('addCallNote') ? (
        <NewNote
          can={can}
          {...(type === undefined || recordId === undefined
            ? {}
            : { about: { type: type as RecordType, id: recordId } })}
        />
      ) : null}
      <Card title="Earlier">
        <ErrorNote error={list.error} />
        {list.data?.length === 0 ? <Empty>No call notes yet.</Empty> : null}
        <NoteList notes={list.data ?? []} />
      </Card>
    </>
  );
}

function NoteList({ notes }: { notes: CallNote[] }) {
  return (
    <ul className="list">
      {notes.map((n) => (
        <li key={n.id}>
          <a href={`#/call-notes/${n.id}`}>{n.title}</a>{' '}
          <span className="muted small">
            {[
              n.title === KINDS[n.kind] ? null : KINDS[n.kind],
              when(n.happenedAt),
              n.contactName ?? n.companyName ?? n.dealName,
              n.createdByName,
            ]
              .filter((x) => x !== null)
              .join(' · ')}
          </span>
          {n.summary === null ? null : <p>{n.summary}</p>}
        </li>
      ))}
    </ul>
  );
}

type Way = 'record' | 'file' | 'type';
const WAYS: Record<Way, string> = {
  record: 'Record now',
  file: 'Choose a recording',
  type: 'Type or paste the text',
};

function NewNote({ can, about }: { can: Can; about?: { type: RecordType; id: string } }) {
  const speech = useLoad<Speech>('speechStatus');
  const [kind, setKind] = useState<Kind>('call');
  const [way, setWay] = useState<Way>();
  const [title, setTitle] = useState('');
  const [linkType, setLinkType] = useState<RecordType>(about?.type ?? 'contact');
  const [linkId, setLinkId] = useState(about?.id ?? '');
  const [agreed, setAgreed] = useState(false);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [active, setActive] = useState(false);
  const [text, setText] = useState('');
  const [keep, setKeep] = useState(false);
  const [language, setLanguage] = useState<string>();
  const { busy, error, run, setError } = useAction();
  if (speech.data === null) {
    return speech.error === null ? (
      <Loading what="recording" />
    ) : (
      <ErrorNote error={speech.error} />
    );
  }
  const status = speech.data;
  const shown = way ?? (status.ready ? 'record' : 'type');
  const spoken = shown !== 'type';
  const installed = status.languages.filter((l) => l.installed);
  // Your own words after a visit need nobody's agreement.
  const needsYes = shown === 'record' && kind !== 'visit';
  const ready = spoken ? recording !== null && !active : text.trim() !== '';
  const save = () => {
    void run(async () => {
      const lang = language ?? status.best ?? installed[0]?.id;
      const note = await call<CallNote>('addCallNote', {
        note: {
          kind,
          ...(title.trim() === '' ? {} : { title: title.trim() }),
          ...(linkId === '' ? {} : { [`${linkType}Id`]: linkId }),
          ...(spoken && recording !== null
            ? {
                sound: { name: recording.name, data: await base64(recording.blob) },
                keepSound: keep,
                ...(lang === undefined ? {} : { language: lang }),
              }
            : { transcript: text }),
        },
      });
      await call('readCallNote', { id: note.id });
      go(`/call-notes/${note.id}`);
    });
  };
  return (
    <Card title="New notes">
      <ErrorNote error={error} />
      <div className="form-grid">
        <Field label="What was it?">
          <select
            value={kind}
            disabled={active}
            onChange={(e) => {
              setKind(e.target.value as Kind);
            }}
          >
            {Object.entries(KINDS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Title (optional)">
          <input
            value={title}
            maxLength={200}
            onChange={(e) => {
              setTitle(e.target.value);
            }}
          />
        </Field>
        <Field label="Who or what it was about">
          <select
            value={linkType}
            onChange={(e) => {
              setLinkType(e.target.value as RecordType);
              setLinkId('');
            }}
          >
            <option value="contact">A contact</option>
            <option value="company">A company</option>
            <option value="deal">A deal</option>
          </select>
        </Field>
        <Field label="How do you want to add it?">
          <select
            value={shown}
            disabled={active}
            onChange={(e) => {
              setWay(e.target.value as Way);
              setRecording(null);
              setError(null);
            }}
          >
            {Object.entries(WAYS).map(([w, label]) => (
              <option key={w} value={w}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        {spoken && installed.length > 1 ? (
          <Field label="Spoken language">
            <select
              value={language ?? status.best ?? ''}
              onChange={(e) => {
                setLanguage(e.target.value);
              }}
            >
              {installed.map((l) => (
                <option key={l.id} value={l.id}>
                  {languageName(l.id)}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <div className="row">
          <span>Which one (leave empty and SAM looks for it)</span>
          {about?.id === linkId ? (
            <LinkedTo type={about.type} id={about.id} />
          ) : (
            <RecordPicker
              key={linkType}
              type={linkType}
              value={linkId}
              onChange={setLinkId}
              label={`The ${linkType}`}
            />
          )}
        </div>
      </div>
      {status.problem === null ? null : <p className="notice">{status.problem}</p>}
      {spoken ? (
        <p>
          <strong>Ask everyone first.</strong> In many places you may only record a talk when
          everybody in it agrees.
        </p>
      ) : null}
      {needsYes ? (
        <label className="check">
          <input
            type="checkbox"
            checked={agreed}
            disabled={active}
            onChange={(e) => {
              setAgreed(e.target.checked);
            }}
          />{' '}
          Everyone in it agreed to be recorded
        </label>
      ) : null}
      {shown === 'record' ? (
        <>
          <Recorder disabled={needsYes && !agreed} onDone={setRecording} onActive={setActive} />
          <p className="muted small">
            The first time, macOS asks whether SAM may use the microphone. SAM records only between
            Record and Stop.
          </p>
        </>
      ) : shown === 'file' ? (
        <Field label="Recording (M4A, MP3 or WAV, up to 45 MB)">
          <input
            type="file"
            accept="audio/*,.m4a,.mp3,.wav,.aac,.caf"
            onChange={(e) => {
              const file = e.target.files?.[0];
              const tooBig = file !== undefined && file.size > MAX_BYTES;
              setError(tooBig ? 'That recording is larger than 45 MB. Add it in parts.' : null);
              setRecording(file === undefined || tooBig ? null : { name: file.name, blob: file });
            }}
          />
        </Field>
      ) : (
        <Field label="What was said">
          <textarea
            rows={7}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
        </Field>
      )}
      {spoken && recording !== null && !active ? (
        <>
          <p role="status">
            Ready: {recording.name} ({size(recording.blob.size)})
          </p>
          <Field label="When it is written down">
            <select
              value={keep ? 'keep' : 'delete'}
              onChange={(e) => {
                setKeep(e.target.value === 'keep');
              }}
            >
              <option value="delete">Delete the recording</option>
              <option value="keep">Keep the recording</option>
            </select>
          </Field>
        </>
      ) : null}
      <div className="row">
        <button type="button" className="primary" disabled={busy || !ready} onClick={save}>
          {busy ? 'Saving…' : 'Save and read'}
        </button>
      </div>
      {can('getSpeechLanguage') && status.languages.some((l) => !l.installed) ? (
        <MoreLanguages speech={status} done={speech.reload} />
      ) : null}
    </Card>
  );
}

function LinkedTo({ type, id }: { type: RecordType; id: string }) {
  return (
    <p>
      The {type} you came from (<a href={`#/${RECORD_PATHS[type]}/${id}`}>open</a>)
    </p>
  );
}

/** Another language comes from Apple, and only when someone presses the button. */
function MoreLanguages({ speech, done }: { speech: Speech; done: () => void }) {
  const missing = speech.languages
    .filter((l) => !l.installed)
    .map((l) => ({ id: l.id, name: languageName(l.id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const [chosen, setChosen] = useState(missing[0]?.id ?? '');
  const { busy, error, run } = useAction();
  return (
    <details>
      <summary>Another spoken language</summary>
      <p className="muted">
        macOS downloads the language from Apple once, which can take a while. After that it works
        without the internet, and your recordings stay on this computer.
      </p>
      <ErrorNote error={error} />
      <div className="row">
        <select
          aria-label="Language to get"
          value={chosen}
          onChange={(e) => {
            setChosen(e.target.value);
          }}
        >
          {missing.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy || chosen === ''}
          onClick={() => {
            void run(() => call('getSpeechLanguage', { language: chosen })).then((ok) => {
              if (ok) done();
            });
          }}
        >
          {busy ? 'Getting it…' : 'Get this language'}
        </button>
      </div>
    </details>
  );
}

export function CallNotePage({ id, can }: { id: string; can: Can }) {
  const view = useLoad<NoteView>('callNote', { id });
  const { busy, error, run } = useAction();
  const [text, setText] = useState<string | null>(null);
  const [linking, setLinking] = useState<RecordType | null>(null);
  const step = view.data?.step ?? null;
  const { reload } = view;
  useEffect(() => {
    if (step === null) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [step, reload]);
  if (view.data === null) {
    return view.error === null ? <Loading what="notes" /> : <ErrorNote error={view.error} />;
  }
  const { note: n, problem, suggestions } = view.data;
  const edit = can('updateCallNote');
  const change = (patch: Record<string, unknown>) =>
    run(() => call('updateCallNote', { id, patch })).then((ok) => {
      reload();
      return ok;
    });
  const read = () => {
    void run(() => call('readCallNote', { id })).then(reload);
  };
  return (
    <>
      <Header title={n.title}>
        {can('deleteCallNote') ? (
          <button
            type="button"
            disabled={busy || step !== null}
            onClick={() => {
              if (!window.confirm('Delete these notes and their recording for good?')) return;
              void run(() => call('deleteCallNote', { id })).then((ok) => {
                if (ok) go('/call-notes');
              });
            }}
          >
            Delete notes
          </button>
        ) : null}
      </Header>
      <p className="muted">
        <a href="#/call-notes">All call notes</a> · {KINDS[n.kind]}, {when(n.happenedAt)}
        {n.createdByName === null ? '' : ` by ${n.createdByName}`}
      </p>
      <ErrorNote error={error ?? view.error} />
      {step === null ? null : (
        <p className="notice" role="status">
          {step === 'writing'
            ? 'This computer is writing down the recording…'
            : 'The AI on this computer is reading the text. This can take a minute or two…'}
        </p>
      )}
      {problem === null ? null : (
        <p className="notice" role="alert">
          {problem}
        </p>
      )}
      <Card title="Who it was with">
        <ul className="list">
          {TYPES.map((type) => {
            const linked = { contact: n.contactId, company: n.companyId, deal: n.dealId }[type];
            const name = { contact: n.contactName, company: n.companyName, deal: n.dealName }[type];
            return (
              <li key={type} className="row between">
                <span>
                  {{ contact: 'Contact', company: 'Company', deal: 'Deal' }[type]}:{' '}
                  {linked === null ? (
                    <span className="muted">nobody chosen</span>
                  ) : (
                    <a href={`#/${RECORD_PATHS[type]}/${linked}`}>{name ?? 'No name'}</a>
                  )}
                </span>
                {!edit ? null : linking === type ? (
                  <RecordPicker
                    type={type}
                    value={linked ?? ''}
                    onChange={(to) => {
                      setLinking(null);
                      void change({ [`${type}Id`]: to === '' ? null : to });
                    }}
                    label={`The ${type}`}
                  />
                ) : (
                  <button
                    type="button"
                    className="link"
                    aria-label={`Choose the ${type}`}
                    onClick={() => {
                      setLinking(type);
                    }}
                  >
                    {linked === null ? 'Choose' : 'Change'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </Card>
      {n.summary === null ? null : (
        <Card title="Summary">
          <p className="pre">{n.summary}</p>
          {n.warning === null ? null : <p className="warn">{n.warning}</p>}
          <p className="muted small">Written by the AI from the text below. Check it.</p>
        </Card>
      )}
      {suggestions.length === 0 ? null : (
        <Card title="SAM suggests">
          <SuggestionList items={suggestions} can={can} changed={reload} />
        </Card>
      )}
      {n.transcript !== null && can('callNumbers') ? (
        <TalkNumbers key={n.transcript} noteId={id} />
      ) : null}
      <Card title="What was said">
        {n.transcript === null && text === null ? (
          <Empty>Not written down yet.</Empty>
        ) : text === null ? (
          <p className="pre">{n.transcript}</p>
        ) : (
          <textarea
            aria-label="What was said"
            rows={12}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
        )}
        <div className="row">
          {text !== null ? (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy || text.trim() === ''}
                onClick={() => {
                  void change({ transcript: text }).then((ok) => {
                    if (ok) setText(null);
                  });
                }}
              >
                Save text
              </button>
              <button
                type="button"
                onClick={() => {
                  setText(null);
                }}
              >
                Cancel
              </button>
            </>
          ) : step === null ? (
            <>
              {can('readCallNote') ? (
                <button type="button" disabled={busy} onClick={read}>
                  {n.transcript === null
                    ? 'Write it down'
                    : n.summary === null
                      ? 'Have the AI read it'
                      : 'Have the AI read it again'}
                </button>
              ) : null}
              {edit ? (
                <button
                  type="button"
                  onClick={() => {
                    setText(n.transcript ?? '');
                  }}
                >
                  {n.transcript === null ? 'Type it instead' : 'Correct the text'}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
        {n.sound === null ? null : (
          <p className="row">
            <span>
              Recording: {n.sound.name} ({size(n.sound.sizeBytes)})
            </span>
            <button
              type="button"
              className="link"
              onClick={() => {
                void run(() => downloadFrom('callSound', { id }, n.sound?.name ?? 'recording'));
              }}
            >
              Download
            </button>
            {can('deleteCallSound') && step === null ? (
              <button
                type="button"
                className="link danger"
                onClick={() => {
                  if (!window.confirm('Delete the recording for good? The text stays.')) return;
                  void run(() => call('deleteCallSound', { id })).then(reload);
                }}
              >
                Delete the recording
              </button>
            ) : null}
          </p>
        )}
      </Card>
    </>
  );
}

/** On a contact, company or deal: what was said, and what SAM suggests because of it. */
export function CallNotesCard({
  type,
  id,
  can,
  changed,
}: {
  type: RecordType;
  id: string;
  can: Can;
  changed: () => void;
}) {
  const about = { [`${type}Id`]: id };
  const notes = useLoad<CallNote[]>(can('callNotes') ? 'callNotes' : null, { about });
  if (!can('callNotes')) return null;
  return (
    <>
      <RecordSuggestions about={about} can={can} changed={changed} />
      <Card
        title="Calls, meetings and visits"
        {...(can('addCallNote')
          ? { actions: <a href={`#/call-notes/new-${type}-${id}`}>Record or write one</a> }
          : {})}
      >
        <ErrorNote error={notes.error} />
        {notes.data?.length === 0 ? <Empty>No notes of what was said yet.</Empty> : null}
        <NoteList notes={(notes.data ?? []).slice(0, 5)} />
      </Card>
    </>
  );
}

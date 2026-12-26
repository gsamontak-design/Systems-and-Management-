import { useEffect, useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { languageName, type Speech } from '../speech.js';
import { ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface View {
  listen: {
    transcript: string;
    seen: { at: number; words: string[]; things: string[] }[];
    summary: string | null;
    warning: string | null;
    seconds: number;
  } | null;
  step: 'writing' | 'reading' | null;
  problem: string | null;
  proposed: number;
}

/** 75 as "1:15". */
const clock = (s: number) =>
  `${String(Math.floor(s / 60))}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** What was said and seen in a sound or video file: ask for it, wait or stop, and read it. */
export function FileListen({ file, can }: { file: { id: string; name: string }; can: Can }) {
  const view = useLoad<View>('fileListen', { id: file.id });
  const { data, reload } = view;
  const busy = data !== null && data.step !== null;
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [busy, reload]);
  if (data === null)
    return view.error === null ? <Loading what="the text" /> : <ErrorNote error={view.error} />;
  const { listen, step } = data;
  return (
    <div className="connection" aria-label={`Text of ${file.name}`} role="group">
      {step === null ? null : (
        <div className="row" role="status">
          <span>
            {step === 'writing'
              ? 'SAM is listening. You can leave this page; the text will be here.'
              : 'SAM is reading the text.'}
          </span>
          <ActionButton
            label="Stop"
            run={() => call('stopListening', { id: file.id })}
            done={reload}
          />
        </div>
      )}
      <ErrorNote error={data.problem} />
      {listen === null ? (
        step === null && can('listenToFile') ? (
          <Ask file={file} started={reload} />
        ) : null
      ) : (
        <>
          {listen.summary === null ? null : <p>{listen.summary}</p>}
          {listen.warning === null ? null : <p className="muted">Check: {listen.warning}</p>}
          {data.proposed === 0 ? null : (
            <p>
              Tasks SAM proposes: {data.proposed}. They wait for your yes under{' '}
              <a href="#/approvals">Approvals</a>.
            </p>
          )}
          <details>
            <summary>Everything that was said ({clock(listen.seconds)})</summary>
            <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {listen.transcript === '' ? 'No words were heard.' : listen.transcript}
            </p>
          </details>
          {listen.seen.length === 0 ? null : (
            <details>
              <summary>What was on the picture</summary>
              <ul>
                {listen.seen.map((s) => (
                  <li key={s.at}>
                    {clock(s.at)}: {[...s.things, ...s.words].join(', ')}
                  </li>
                ))}
              </ul>
              <p className="muted small">
                From a few moments of the video only. This Mac guesses what it sees, in English.
              </p>
            </details>
          )}
          {step === null && can('listenToFile') ? (
            <div className="row">
              {listen.summary === null ? (
                <ActionButton
                  label="Sum it up"
                  run={() => call('listenToFile', { id: file.id })}
                  done={reload}
                />
              ) : null}
              <ActionButton
                label="Delete the text"
                confirm="Delete the text and the summary? The file itself stays."
                run={() => call('deleteFileListen', { id: file.id })}
                done={reload}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Says what is about to happen before it does. */
function Ask({ file, started }: { file: { id: string; name: string }; started: () => void }) {
  const speech = useLoad<Speech>('speechStatus');
  const [language, setLanguage] = useState('');
  const { busy, error, run } = useAction();
  if (speech.data === null)
    return speech.error === null ? <Loading what="speech" /> : <ErrorNote error={speech.error} />;
  const { ready, problem, best } = speech.data;
  if (!ready) return <p className="notice">{problem}</p>;
  const here = speech.data.languages.filter((l) => l.installed);
  return (
    <>
      <p>
        SAM writes down what is said, and for a video also what is on a few pictures of it. This
        takes a while, and the file stays on this Mac. It can be up to one hour long.
      </p>
      <p className="muted">
        The people in a recording should know that it was made and that it is written down. In many
        places the law asks for that.
      </p>
      <div className="row">
        <Field label="Spoken language">
          <select
            value={language === '' ? (best ?? '') : language}
            onChange={(e) => {
              setLanguage(e.target.value);
            }}
          >
            {here.map((l) => (
              <option key={l.id} value={l.id}>
                {languageName(l.id)}
              </option>
            ))}
          </select>
        </Field>
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => {
            void run(() =>
              call('listenToFile', { id: file.id, ...(language === '' ? {} : { language }) }),
            ).then((ok) => {
              if (ok) started();
            });
          }}
        >
          Start listening
        </button>
      </div>
      <p className="muted small">
        Another language? Get it first under <a href="#/call-notes">Call notes</a>.
      </p>
      <ErrorNote error={error} />
    </>
  );
}

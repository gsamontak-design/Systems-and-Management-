import { useState } from 'react';
import { call } from '../api.js';
import { Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Way = 'pages' | 'wikipedia' | 'brave';
interface Here {
  web: { on: boolean; hasKey: boolean; wikipedia: string };
}
interface Checked {
  text: string;
  removed: string[];
  names: string[];
}
interface WebAnswer {
  claims: { says: string; words: string; page: number }[];
  pages: { title: string; url: string; problem: string | null }[];
  note: string | null;
}

/** Looks something up on the web. What goes out is shown first, and can be changed. */
export function WebLookup() {
  const here = useLoad<Here>('aiHere');
  const [question, setQuestion] = useState('');
  const [checked, setChecked] = useState<Checked | null>(null);
  const [words, setWords] = useState('');
  const [way, setWay] = useState<Way>('wikipedia');
  const [addresses, setAddresses] = useState('');
  const [namesOk, setNamesOk] = useState(false);
  const [answer, setAnswer] = useState<WebAnswer | null>(null);
  const action = useAction();
  if (here.data?.web.on !== true) return null;
  const { hasKey, wikipedia } = here.data.web;
  const wikipediaHost = `${wikipedia}.wikipedia.org`;
  const askName =
    (checked?.names.length ?? 0) > 0 || action.error?.includes('or tick that') === true;
  const list = addresses
    .split(/\s+/)
    .map((a) => a.trim())
    .filter((a) => a !== '');

  return (
    <Card title="Look it up on the web">
      <p className="muted">
        For questions about the world outside your business. Nothing goes out until you have seen
        it, and customers’ details never do.
      </p>
      <form
        className="web-check"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            const c = await call<Checked>('prepareWebLookup', { question });
            setChecked(c);
            setWords(c.text);
            setNamesOk(false);
            setAnswer(null);
          });
        }}
      >
        <Field label="Your question for the web">
          <input
            required
            minLength={3}
            maxLength={1000}
            value={question}
            placeholder="How deep should tulip bulbs go?"
            onChange={(e) => {
              setQuestion(e.target.value);
              setChecked(null);
            }}
          />
        </Field>
        <div className="row">
          <button type="submit" disabled={action.busy}>
            Check what goes out
          </button>
        </div>
      </form>
      {checked === null ? null : (
        <form
          className="web-check"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              setAnswer(
                await call<WebAnswer>('webLookup', {
                  lookup: {
                    question,
                    way,
                    namesOk,
                    ...(way === 'pages' ? { addresses: list } : { words }),
                  },
                }),
              );
            });
          }}
        >
          {checked.removed.length === 0 ? null : (
            <p role="note">
              Taken out, because it is about a customer: {checked.removed.join(', ')}.
            </p>
          )}
          <fieldset className="choices">
            <legend>Where to look</legend>
            <label className="row">
              <input
                type="radio"
                name="web-way"
                checked={way === 'wikipedia'}
                onChange={() => {
                  setWay('wikipedia');
                }}
              />
              Wikipedia (free)
            </label>
            <label className="row">
              <input
                type="radio"
                name="web-way"
                checked={way === 'pages'}
                onChange={() => {
                  setWay('pages');
                }}
              />
              Pages I choose (free)
            </label>
            {hasKey ? (
              <label className="row">
                <input
                  type="radio"
                  name="web-way"
                  checked={way === 'brave'}
                  onChange={() => {
                    setWay('brave');
                  }}
                />
                The whole web, with your own Brave Search key
              </label>
            ) : null}
          </fieldset>
          {way === 'pages' ? (
            <Field label="Addresses of up to 4 pages, one on each line">
              <textarea
                required
                rows={3}
                value={addresses}
                placeholder="www.example.com/opening-hours"
                onChange={(e) => {
                  setAddresses(e.target.value);
                }}
              />
            </Field>
          ) : (
            <Field label="These words go out">
              <input
                required
                maxLength={200}
                value={words}
                onChange={(e) => {
                  setWords(e.target.value);
                }}
              />
            </Field>
          )}
          {askName ? (
            <label className="row">
              <input
                type="checkbox"
                checked={namesOk}
                onChange={(e) => {
                  setNamesOk(e.target.checked);
                }}
              />
              {checked.names.length === 0
                ? 'It is not about a customer'
                : `${checked.names.map((n) => `“${n}”`).join(', ')} is also a customer’s name. It is not about them here`}
            </label>
          ) : null}
          <p className="muted small">
            {way === 'pages'
              ? 'SAM opens these pages. Your question stays on this computer.'
              : `Only the words above go to ${way === 'brave' ? 'Brave Search' : wikipediaHost}. Your question stays on this computer.`}
          </p>
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              {action.busy ? 'Looking…' : 'Look it up'}
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error} />
      {answer === null ? null : (
        <div aria-live="polite">
          {answer.claims.length === 0 ? null : (
            <ul>
              {answer.claims.map((c, i) => {
                const page = answer.pages[c.page - 1];
                return (
                  <li key={i}>
                    {c.says}{' '}
                    <span className="muted small">
                      “{c.words}”,{' '}
                      <a href={page?.url} target="_blank" rel="noreferrer">
                        {page?.title}
                      </a>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {answer.note === null ? null : <p role="note">{answer.note}</p>}
          {answer.pages.length === 0 ? null : (
            <>
              <h3>Pages read</h3>
              <ul className="plain">
                {answer.pages.map((p) => (
                  <li key={p.url}>
                    <a href={p.url} target="_blank" rel="noreferrer">
                      {p.title}
                    </a>
                    {p.problem === null ? null : <span className="muted small"> {p.problem}.</span>}
                  </li>
                ))}
              </ul>
              <p className="muted small">
                Written by strangers: check anything important on the page itself.
              </p>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

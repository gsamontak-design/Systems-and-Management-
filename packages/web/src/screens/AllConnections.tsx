import { useState } from 'react';
import { say } from '../language.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, Loading, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

interface Connectable {
  id: string;
  name: string;
  area: string;
  text: string;
  needs: string;
  path: string;
  on: boolean | null;
  proof: 'tests' | 'maker' | 'standard';
  steps?: string[];
  help?: string;
}

const PROOF: Record<Connectable['proof'], string> = {
  tests: 'Tried in tests',
  maker: 'By the maker’s documentation',
  standard: 'By a common standard',
};

/** One list of everything SAM can connect to, with the way to each one's own screen. */
export function AllConnections({ can }: { can: (op: string) => boolean }) {
  const list = useLoad<Connectable[]>('connectables');
  const [find, setFind] = useState('');
  const [onlyOn, setOnlyOn] = useState(false);
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (list.data ?? []).filter((c) => {
    const all = `${c.name} ${c.area} ${c.text}`.toLowerCase();
    return (!onlyOn || c.on === true) && words.every((w) => all.includes(w));
  });
  return (
    <>
      <Header title="All connections" />
      <SettingsTabs current="connect" can={can} />
      <Card>
        <p className="muted">
          Everything SAM can connect to. Nothing is on until you set it up, and every account is
          your own.
        </p>
        <p className="muted small">
          “Tried in tests” means SAM’s own tests run it against a stand-in. “By the maker’s
          documentation” means the steps follow the maker’s help pages, and “By a common standard”
          that email and calendar links work the same everywhere. Nobody has tried those two kinds
          with a real account yet, so try one person or one file first.
        </p>
        <div className="row">
          <Field label="Find an app">
            <input
              type="search"
              value={find}
              onChange={(e) => {
                setFind(e.target.value);
              }}
            />
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={onlyOn}
              onChange={(e) => {
                setOnlyOn(e.target.checked);
              }}
            />{' '}
            Only what is on
          </label>
        </div>
      </Card>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="connections" />
      ) : shown.length === 0 ? (
        <Empty>
          Nothing here. If a program can send or take a webhook, SAM can still work with it: see
          Settings &gt; Webhooks. If Zapier, Make or n8n knows it, join them there. If it saves a
          list as CSV, bring that in under Import.
        </Empty>
      ) : (
        [...new Set(shown.map((c) => c.area))].map((area) => (
          <Card key={area} title={area}>
            <ul className="list">
              {shown
                .filter((c) => c.area === area)
                .map((c) => (
                  <li key={c.id} className="row between">
                    <div>
                      <strong>{c.name}</strong>{' '}
                      {c.on === true ? (
                        <Badge tone="good">On</Badge>
                      ) : c.on === false ? (
                        <Badge>Off</Badge>
                      ) : null}
                      <div>{c.text}</div>
                      <div className="muted small">You need: {c.needs}</div>
                      <div className="muted small">{PROOF[c.proof]}</div>
                      {c.steps === undefined ? null : (
                        <details>
                          <summary>How to do it: {c.name}</summary>
                          <ol className="guide-steps">
                            {c.steps.map((s) => (
                              <li key={s}>{s}</li>
                            ))}
                          </ol>
                          {c.help === undefined ? null : (
                            <a href={c.help} target="_blank" rel="noreferrer">
                              Help page of {c.name}
                            </a>
                          )}
                        </details>
                      )}
                    </div>
                    <a
                      className="button"
                      href={`#/${c.path}`}
                      aria-label={`${c.on === true ? say('Look at') : say('Set up')} ${c.name}`}
                    >
                      {c.on === true ? 'Look at' : 'Set up'}
                    </a>
                  </li>
                ))}
            </ul>
          </Card>
        ))
      )}
    </>
  );
}

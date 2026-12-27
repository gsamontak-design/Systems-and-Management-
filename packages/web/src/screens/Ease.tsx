import { useState } from 'react';
import { call, lastProblem, when } from '../api.js';
import { say } from '../language.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, Field, Header, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
export type SimpleKind = 'bookings' | 'visits' | 'projects' | 'shop' | 'other';
export interface SimpleView {
  kind: SimpleKind;
  pages: string[];
  kept: string[];
}

const KINDS: [SimpleKind, string][] = [
  ['bookings', say('Customers book a time with us')],
  ['visits', say('We go to our customers')],
  ['projects', say('We do projects for clients')],
  ['shop', say('We sell products')],
  ['other', say('Something else')],
];

/** Puts the new menu on the screen: App listens for this. */
const changed = () => window.dispatchEvent(new Event('sam:menu'));
const save = (view: Omit<SimpleView, 'pages'> | null) =>
  call('saveSimpleView', { view }).then(changed);

export const keepInMenu = (view: SimpleView, page: string) =>
  save({ kind: view.kind, kept: [...view.kept, page] });

/** Asks what kind of business it is, and shortens the menu to what such a business uses. */
export function SimpleViewCard() {
  const now = useLoad<SimpleView | null>('simpleView');
  return (
    <Card title="A shorter menu">
      <p className="muted">
        How does your business work? SAM then shows only what you need most. The rest stays under
        “Show more”.
      </p>
      <div className="row">
        {KINDS.map(([kind, label]) => (
          <ActionButton
            key={kind}
            label={label}
            primary={now.data?.kind === kind}
            run={() => save({ kind, kept: now.data?.kept ?? [] })}
            done={now.reload}
          />
        ))}
        {now.data === null ? null : (
          <ActionButton label="Show the full menu" run={() => save(null)} done={now.reload} />
        )}
      </div>
    </Card>
  );
}

interface StaysOn {
  switches: { login: boolean | null; awake: boolean; mac: boolean } | null;
  gaps: { from: string; to: string; sentAfter: number }[];
  check: { at: string; problems: string[] } | null;
}

/** Keeps SAM running, and says honestly when it did not. */
export function StaysOnCard({ can }: { can: Can }) {
  const loaded = useLoad<StaysOn>('staysOn');
  if (loaded.data === null) return null;
  const { switches, gaps, check } = loaded.data;
  return (
    <Card title="Is SAM always running?">
      <p className="muted">
        Reminders, bookings and automations only work while this computer is on and SAM is open.
      </p>
      {switches?.mac !== true || !can('setOpenAtLogin') ? null : (
        <div className="row">
          {switches.login === null ? null : (
            <ActionButton
              label={switches.login ? 'Don’t open SAM at login' : 'Open SAM at login'}
              run={() => call('setOpenAtLogin', { on: switches.login !== true })}
              done={loaded.reload}
            />
          )}
          <ActionButton
            label={switches.awake ? 'Let the Mac sleep again' : 'Stay awake while plugged in'}
            run={() => call('setStayAwake', { on: !switches.awake })}
            done={loaded.reload}
          />
        </div>
      )}
      {check === null ? null : (
        <div role="status">
          <p>
            <Badge tone={check.problems.length === 0 ? 'good' : 'warn'}>
              {check.problems.length === 0 ? say('all well') : say('look at this')}
            </Badge>{' '}
            Morning check of {when(check.at)}
          </p>
          <ul>
            {check.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {gaps.length === 0 ? null : (
        <details>
          <summary>When SAM did not run</summary>
          <ul>
            {gaps.map((g) => (
              <li key={g.from}>
                {when(g.from)} to {when(g.to)}
                {g.sentAfter === 0
                  ? null
                  : `. ${String(g.sentAfter)} emails or texts went out right after it.`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

interface AboutSam {
  version: string | null;
  build: string | null;
  support: string | null;
  system: string;
}

/** Tells the makers of SAM what went wrong. The person sees every word that goes out. */
export function GetHelp({ screen }: { screen: string }) {
  const about = useLoad<AboutSam>('aboutThisSam');
  const [words, setWords] = useState('');
  const [copied, setCopied] = useState(false);
  if (about.data === null) return null;
  const { version, build, support, system } = about.data;
  const report = [
    words.trim() === '' ? 'What happened: (please write it here)' : words.trim(),
    '',
    `SAM ${version ?? 'from source code'}${build === null ? '' : ` (${build})`}`,
    `Computer: ${system}`,
    `Screen: ${screen}`,
    `Last error: ${lastProblem() ?? 'none since SAM was opened'}`,
  ].join('\n');
  return (
    <>
      <Header title="Get help" />
      <Card title="Report a problem">
        <Field label="What did you do, and what went wrong?">
          <textarea
            rows={4}
            value={words}
            onChange={(e) => {
              setWords(e.target.value);
              setCopied(false);
            }}
          />
        </Field>
        <p className="muted">
          This is all that is sent. SAM adds nothing about your customers, so please leave their
          names out too.
        </p>
        <pre className="pre" aria-label="Your report">
          {report}
        </pre>
        <ActionButton
          label={copied ? 'Copied' : 'Copy the report'}
          run={() => navigator.clipboard.writeText(report)}
          done={() => {
            setCopied(true);
          }}
        />
        {support === null ? (
          <p className="muted">Copy it and send it to whoever gave you SAM.</p>
        ) : (
          <p>
            <a
              className="button primary"
              href={`mailto:${support}?subject=${encodeURIComponent('Help with SAM')}&body=${encodeURIComponent(report)}`}
            >
              Write the email
            </a>{' '}
            <span className="muted">It opens in your mail program, to {support}.</span>
          </p>
        )}
      </Card>
      <p>
        Looking for how something works? <a href="#/guide">Open the guide</a>.
      </p>
    </>
  );
}

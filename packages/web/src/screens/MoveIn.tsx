import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { ContactTabs } from './ContactTools.js';
import { count } from './WorkReports.js';

type Can = (op: string) => boolean;
type Source = 'hubspot' | 'mailchimp' | 'salesforce';

const SOURCES: Record<Source, { name: string; steps: string[]; consent: string }> = {
  hubspot: {
    name: 'HubSpot',
    steps: [
      'In HubSpot, open Contacts, then Companies, then Deals. In each, press Export and choose CSV with all properties and the ids of associated records.',
      'You can export notes, calls and tasks the same way.',
    ],
    consent:
      'People who unsubscribed from all email in HubSpot stay unsubscribed. HubSpot’s files don’t show who agreed to marketing, so nobody is signed up.',
  },
  mailchimp: {
    name: 'Mailchimp',
    steps: [
      'In Mailchimp, open your audience, choose “Export audience”, and download the file.',
      'Open the ZIP file and choose every CSV in it. Don’t rename them: their names say who is subscribed.',
    ],
    consent:
      'People who are subscribed in Mailchimp are signed up here, with the date they signed up. Unsubscribed people and dead addresses can’t be emailed from SAM.',
  },
  salesforce: {
    name: 'Salesforce',
    steps: [
      'In Salesforce, open Setup > Data Export, and export at least Account, Contact, Lead, Opportunity, Task, Event and Note.',
      'Open the ZIP file and choose those CSV files.',
    ],
    consent:
      'People marked “Email Opt Out” stay unsubscribed. Salesforce’s files don’t show who agreed to marketing, so nobody is signed up.',
  },
};
const WHAT: Record<string, string> = {
  companies: 'Companies',
  contacts: 'People',
  deals: 'Deals',
  history: 'Notes and tasks',
};

interface Made {
  company: number;
  contact: number;
  deal: number;
  note: number;
  task: number;
}
interface Result {
  id: string | null;
  files: {
    name: string;
    what: string | null;
    rows: number;
    columnsLeft: string[];
    leftOut: number;
  }[];
  made: Made;
  known: number;
  pipelines: string[];
  subscribed: number;
  unsubscribed: number;
  dead: number;
  keptAsIs: number;
  problems: { file: string; line: number; message: string }[];
}
interface MoveMade {
  id: string;
  source: Source;
  by: string | null;
  madeAt: string;
  undoneAt: string | null;
  made: Made;
}

const madeText = (m: Made) =>
  [
    m.contact === 1 ? '1 person' : `${String(m.contact)} people`,
    m.company === 1 ? '1 company' : `${String(m.company)} companies`,
    count(m.deal, 'deal'),
    count(m.note, 'note'),
    count(m.task, 'task'),
  ].join(', ');

/** The server takes at most this much at once (server.ts bodyLimit). */
const MOST = 13 * 1024 * 1024;

function ResultCard({ r }: { r: Result }) {
  const trial = r.id === null;
  return (
    <Card title={trial ? 'What would happen (nothing saved yet)' : 'Moved in'}>
      <p role="status">
        {trial ? 'New: ' : 'Added: '}
        {madeText(r.made)}.
      </p>
      <ul className="list">
        <li>In SAM already, only empty fields filled in: {r.known}</li>
        <li>Signed up for marketing emails: {r.subscribed}</li>
        <li>Kept unsubscribed: {r.unsubscribed}</li>
        {r.dead === 0 ? null : <li>Dead addresses that are never emailed: {r.dead}</li>}
        {r.keptAsIs === 0 ? null : (
          <li>Signed up in SAM later than they left there, so left as they are: {r.keptAsIs}</li>
        )}
        {r.pipelines.length === 0 ? null : (
          <li>
            New pipelines: {r.pipelines.join(', ')}. The files don’t give the order of the stages,
            so look at it afterwards in Settings &gt; Pipelines.
          </li>
        )}
      </ul>
      <div className="sideways">
        <table className="table">
          <thead>
            <tr>
              <th>File</th>
              <th>Holds</th>
              <th>Rows</th>
              <th>Columns SAM leaves out</th>
            </tr>
          </thead>
          <tbody>
            {r.files.map((f, i) => (
              <tr key={`${String(i)} ${f.name}`}>
                <td>{f.name}</td>
                <td>
                  {f.what === null ? <Badge tone="warn">Not recognised</Badge> : WHAT[f.what]}
                </td>
                <td>
                  {f.rows}
                  {f.leftOut === 0 ? '' : `, ${String(f.leftOut)} empty or deleted`}
                </td>
                <td className="muted small">{f.columnsLeft.join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {r.problems.length === 0 ? null : (
        <>
          <h3>Rows that are left out: {r.problems.length}</h3>
          <ul className="list">
            {r.problems.slice(0, 50).map((p) => (
              <li key={`${p.file} ${String(p.line)}`}>
                {p.file}, line {p.line}: {p.message}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function Moves({ version }: { version: number }) {
  const list = useLoad<MoveMade[]>('moves', { version });
  const [note, setNote] = useState<string | null>(null);
  if (list.data === null || list.data.length === 0) return <ErrorNote error={list.error} />;
  return (
    <Card title="Earlier moves">
      {note === null ? null : <p role="status">{note}</p>}
      <ul className="list">
        {list.data.map((m) => (
          <li key={m.id} className="row between">
            <span>
              {SOURCES[m.source].name}, {when(m.madeAt)}
              {m.by === null ? '' : `, by ${m.by}`}: {madeText(m.made)}
            </span>
            {m.undoneAt === null ? (
              <ActionButton
                label="Undo this move"
                confirm="Take out everything this move added? What you changed or used since stays."
                run={async () => {
                  const r = await call<{ removed: number; kept: number }>('undoMove', { id: m.id });
                  setNote(
                    `Taken out: ${String(r.removed)}. Kept because it was changed or used since: ${String(r.kept)}.`,
                  );
                }}
                done={list.reload}
              />
            ) : (
              <Badge>Undone</Badge>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function MoveIn({ can }: { can: Can }) {
  const [source, setSource] = useState<Source>('hubspot');
  const [files, setFiles] = useState<{ name: string; csv: string }[]>([]);
  const [result, setResult] = useState<Result | null>(null);
  const [version, setVersion] = useState(0);
  const { busy, error, run } = useAction();
  const s = SOURCES[source];
  const go = (dryRun: boolean) =>
    run(async () => {
      setResult(await call<Result>('moveIn', { source, files, dryRun }));
      if (!dryRun) setVersion((v) => v + 1);
    });
  return (
    <>
      <Header title="Move in from another program" />
      <ContactTabs current="move-in" can={can} />
      <Card title="1. Where do you come from?">
        <Field label="Program">
          <select
            value={source}
            onChange={(e) => {
              setSource(e.target.value as Source);
              setResult(null);
            }}
          >
            {(Object.keys(SOURCES) as Source[]).map((k) => (
              <option key={k} value={k}>
                {SOURCES[k].name}
              </option>
            ))}
          </select>
        </Field>
        <ol className="muted">
          {s.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <p className="muted">{s.consent}</p>
        <Field label={`Files from ${s.name}`}>
          <input
            type="file"
            multiple
            accept=".csv,text/csv,text/plain"
            onChange={(e) => {
              const chosen = [...(e.target.files ?? [])];
              setResult(null);
              void run(async () => {
                setFiles([]);
                if (chosen.reduce((sum, f) => sum + f.size, 0) > MOST) {
                  throw new Error(
                    'These files are too large to take at once. Move them in a few at a time, companies and people first.',
                  );
                }
                setFiles(
                  await Promise.all(
                    chosen.map(async (f) => ({ name: f.name, csv: await f.text() })),
                  ),
                );
              });
            }}
          />
        </Field>
      </Card>
      <Card title="2. Look first, then move in">
        <p className="muted">
          Everything keeps its real date, and no automation starts because of it. Moving in again
          later adds only what is new.
        </p>
        <ErrorNote error={error} />
        <div className="row">
          <button type="button" disabled={busy || files.length === 0} onClick={() => void go(true)}>
            See what would happen
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || result?.id !== null}
            onClick={() => void go(false)}
          >
            Move in
          </button>
        </div>
      </Card>
      {result === null ? null : <ResultCard r={result} />}
      <Moves version={version} />
    </>
  );
}

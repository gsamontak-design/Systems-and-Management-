import { Fragment, useEffect, useState } from 'react';
import { call, day, downloadFrom, money, when, type FileLink } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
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
import { SettingsTabs } from './Admin.js';
import { FolderPicker } from './FolderPicker.js';
import { MoneyTabs } from './Money.js';
import { RecordPicker } from './RecordPicker.js';

type Can = (op: string) => boolean;
interface Part {
  kind?: string;
  text: string;
}

function Parts({ parts }: { parts: Part[] }) {
  return parts.map((p) =>
    p.kind === 'heading' ? (
      <h3 key={p.text}>{p.text}</h3>
    ) : (
      <p key={p.text} className={p.kind === 'note' ? 'muted' : undefined}>
        {p.text}
      </p>
    ),
  );
}

// ---- What clients see ----

export function WhatClientsSee({ can }: { can: Can }) {
  return (
    <>
      <Header title="What clients see" />
      <SettingsTabs current="clients-see" can={can} />
      <LetterCard />
      <AboutCard />
    </>
  );
}

function LetterCard() {
  const { data, error, reload } = useLoad<{
    parts: Part[];
    note: string;
    versions: { version: number; at: string }[];
  }>('clientLetter');
  const get = (version?: number) =>
    downloadFrom(
      'clientLetterPdf',
      version === undefined ? {} : { version },
      `how-we-use-ai${version === undefined ? '' : `-${String(version)}`}.pdf`,
    );
  return (
    <Card title="A page for clients: how you use AI">
      <p className="muted">
        SAM writes this from your settings, so it is always true. When you change a setting, the
        page changes and gets a new number. Have a lawyer look at it if your work has its own rules.
      </p>
      <ErrorNote error={error} />
      {error !== null ? null : data === null ? (
        <Loading what="the page" />
      ) : (
        <>
          <blockquote>
            <Parts parts={data.parts} />
            <p className="muted">{data.note}</p>
          </blockquote>
          <ActionButton label="Download it as a PDF" primary run={() => get()} done={reload} />
          {data.versions.length < 2 ? null : (
            <details>
              <summary>Earlier ones</summary>
              {data.versions.map((v) => (
                <div key={v.version} className="row">
                  <span>
                    Version {v.version}, since {day(v.at)}
                  </span>
                  <ActionButton
                    label={`Download version ${String(v.version)}`}
                    run={() => get(v.version)}
                  />
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </Card>
  );
}

interface AboutState {
  settings: { on: boolean; fields: string[] };
  fields: { key: string; label: string }[];
  owner: boolean;
  relayOld: boolean;
}
interface About {
  details: [string, string][];
  consents: [string, string][];
  messages: { from: 'you' | 'team' | 'ai'; text: string; at: string }[];
  ai: { on: string; what: string }[];
}

function AboutCard() {
  const { data, error, reload } = useLoad<AboutState>('portalAbout');
  const [fields, setFields] = useState<string[] | null>(null);
  const [who, setWho] = useState('');
  const chosen = fields ?? data?.settings.fields ?? [];
  const look = useLoad<About>(who === '' ? null : 'portalAboutOf', {
    contactId: who,
    fields: chosen,
  });
  const save = (on: boolean) => call('savePortalAbout', { settings: { on, fields: chosen } });
  const done = () => {
    setFields(null);
    reload();
  };
  return (
    <Card title="“What we know about you” in the customer portal">
      <p className="muted">
        Customers with a portal link can read their own details, messages and consents, and when the
        AI read about them. They can ask you to correct or remove something, and that comes in as a
        ticket. Your notes, calls and tasks are never shown.
      </p>
      <ErrorNote error={error} />
      {data === null ? (
        <Loading what="the settings" />
      ) : (
        <>
          <p role="status">
            {data.settings.on ? (
              <Badge tone="good">customers can see it</Badge>
            ) : (
              <Badge>off</Badge>
            )}
          </p>
          {data.settings.on && data.relayOld ? (
            <p className="error">
              Your online relay is older than this and does not show it yet. It needs an update.
            </p>
          ) : null}
          {data.fields.length === 0 ? null : (
            <fieldset className="plain-set">
              <legend>Your own fields they may also see</legend>
              {data.fields.map((f) => (
                <label key={f.key} className="check">
                  <input
                    type="checkbox"
                    disabled={!data.owner}
                    checked={chosen.includes(f.key)}
                    onChange={(e) => {
                      setFields(
                        e.target.checked ? [...chosen, f.key] : chosen.filter((k) => k !== f.key),
                      );
                    }}
                  />
                  {f.label}
                </label>
              ))}
            </fieldset>
          )}
          <h3>Look at it first</h3>
          <RecordPicker type="contact" label="Customer" value={who} onChange={setWho} />
          <ErrorNote error={look.error} />
          {look.data === null ? null : <AboutView about={look.data} />}
          {!data.owner ? (
            <p className="muted">Only the owner can change this.</p>
          ) : (
            <div className="row">
              {data.settings.on ? (
                <>
                  {fields === null ? null : (
                    <ActionButton
                      label="Save the fields"
                      primary
                      run={() => save(true)}
                      done={done}
                    />
                  )}
                  <ActionButton label="Stop showing it" run={() => save(false)} done={done} />
                </>
              ) : look.data === null ? (
                <p className="muted">
                  Choose a customer to see their page. Then you can switch it on.
                </p>
              ) : (
                <ActionButton
                  label="Let customers see this"
                  primary
                  run={() => save(true)}
                  done={done}
                />
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function AboutView({ about }: { about: About }) {
  const facts = (rows: [string, string][]) => (
    <dl className="details">
      {rows.map(([k, v]) => (
        <Fragment key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </Fragment>
      ))}
    </dl>
  );
  const names = { you: 'The customer', team: 'You', ai: 'Your AI' };
  return (
    <blockquote>
      {facts(about.details)}
      <h4>What they agreed to</h4>
      {facts(about.consents)}
      <h4>When the AI read about them</h4>
      {about.ai.length === 0 ? (
        <p>It has not.</p>
      ) : (
        <ul>
          {about.ai.map((l) => (
            <li key={l.on + l.what}>
              {l.on}: {l.what}
            </li>
          ))}
        </ul>
      )}
      <h4>Messages</h4>
      {about.messages.length === 0 ? <p>None.</p> : null}
      <ul>
        {about.messages.slice(0, 10).map((m) => (
          <li key={m.at + m.text}>
            {names[m.from]}, {when(m.at)}: {m.text}
          </li>
        ))}
      </ul>
      {about.messages.length > 10 ? (
        <p className="muted">And {about.messages.length - 10} older ones.</p>
      ) : null}
    </blockquote>
  );
}

// ---- The yearly copy ----

interface OpenCopy {
  last: {
    at: string;
    into: string;
    papers: number;
    pages: number;
    files: number;
    problems: string[];
  } | null;
  due: boolean;
}

export function OpenCopyCard({ can }: { can: Can }) {
  const { data, error, reload } = useLoad<OpenCopy>('openCopy');
  const [folder, setFolder] = useState('');
  const last = data?.last ?? null;
  return (
    <Card title="A yearly copy you can read without SAM">
      <p className="muted">
        One folder with web pages, tables, files and every invoice and quote as a PDF. It opens in
        any browser, on any computer, also when SAM is long gone. SAM reminds you once a year, and
        opens each copy to check that nothing is missing. This copy is not locked, so keep it
        somewhere safe.
      </p>
      <ErrorNote error={error} />
      {data?.due === true ? (
        <p role="status">
          <Badge tone="warn">it is time for a new one</Badge>
        </p>
      ) : null}
      {last === null ? null : (
        <p>
          <Badge tone={last.problems.length === 0 ? 'good' : 'bad'}>
            {last.problems.length === 0 ? 'made and checked' : 'not complete'}
          </Badge>{' '}
          {when(last.at)}, in {last.into}: {last.papers} papers, {last.pages} pages and {last.files}{' '}
          files. Open “1 Open this first” in that folder.
        </p>
      )}
      {last === null || last.problems.length === 0 ? null : (
        <ul>
          {last.problems.slice(0, 20).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {can('makeOpenCopy') ? (
        <>
          <FolderPicker label="Where the yearly copy goes" value={folder} onChange={setFolder} />
          {folder.trim() === '' ? null : (
            <ActionButton
              label="Make the copy"
              primary
              run={() => call('makeOpenCopy', { folder })}
              done={reload}
            />
          )}
        </>
      ) : null}
    </Card>
  );
}

// ---- For a buyer ----

interface Handover {
  currency: string;
  leftOut: string[];
  years: { year: string; cents: number }[];
  customers: { name: string; cents: number; share: number }[];
  moreCustomers: number;
  work: { name: string; cents: number; share: number }[];
  biggestShare: number | null;
  repeat: { name: string; customer: string; monthly: string }[];
  repeatMonthly: string[];
  contracts: { name: string; customer: string; until: string | null }[];
  equipment: { name: string; kind: string }[];
  ways: { name: string; steps: number }[];
  ready: number;
  checks: { ok: boolean; what: string; todo: string | null }[];
}

const share = (n: number) => `${String(Math.round(n * 100))}%`;

export function ForABuyer({ can }: { can: Can }) {
  const [names, setNames] = useState(false);
  const { data: h, error } = useLoad<Handover>('handover', { names });
  return (
    <>
      <Header title="For a buyer" />
      <MoneyTabs current="for-a-buyer" can={can} />
      <p>
        What somebody asks before they buy a business, from what is in SAM. Your accountant still
        has to make the official figures.
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={names}
          onChange={(e) => {
            setNames(e.target.checked);
          }}
        />
        Show the names of customers
      </label>
      <ErrorNote error={error} />
      {h === null ? (
        <Loading what="the figures" />
      ) : (
        <>
          <Card title={`Ready to show a buyer: ${String(h.ready)}%`}>
            <ul className="plain">
              {h.checks.map((c) => (
                <li key={c.what}>
                  <Badge tone={c.ok ? 'good' : 'warn'}>{c.ok ? 'there' : 'missing'}</Badge> {c.what}
                  {c.todo === null ? null : <span className="muted">. {c.todo}</span>}
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Income">
            {h.leftOut.length === 0 ? null : (
              <p className="error">
                Not counted: what was paid in {h.leftOut.join(', ')}, because SAM has no exchange
                rate for it. You can set one in <a href="#/settings">Settings</a>.
              </p>
            )}
            {h.years.length === 0 ? <Empty>No payments are in SAM yet.</Empty> : null}
            <Rows
              head={['Year', 'Paid by customers']}
              rows={h.years.map((y) => [y.year, money(y.cents, h.currency)])}
            />
            <Rows
              head={['Customer, last 12 months', 'Paid', 'Part']}
              rows={h.customers.map((c) => [c.name, money(c.cents, h.currency), share(c.share)])}
            />
            {h.moreCustomers === 0 ? null : <p className="muted">And {h.moreCustomers} more.</p>}
            <Rows
              head={['Kind of work, last 12 months', 'Invoiced before tax', 'Part']}
              rows={h.work.map((w) => [w.name, money(w.cents, h.currency), share(w.share)])}
            />
          </Card>
          <Card title="What stays">
            <Rows
              head={['Income that comes back', 'Customer', 'A month']}
              rows={h.repeat.map((r) => [r.name, r.customer, r.monthly])}
            />
            <Rows
              head={['Contract', 'Customer', 'Until']}
              rows={h.contracts.map((c) => [
                c.name,
                c.customer,
                c.until === null ? 'No end date' : day(c.until),
              ])}
            />
            <Rows head={['Equipment', 'Kind']} rows={h.equipment.map((e) => [e.name, e.kind])} />
            <Rows
              head={['How we do things', 'Steps']}
              rows={h.ways.map((w) => [w.name, String(w.steps)])}
            />
            {h.repeat.length + h.contracts.length + h.equipment.length + h.ways.length === 0 ? (
              <Empty>Nothing yet. The list above says what to add.</Empty>
            ) : null}
          </Card>
          <ShareCard names={names} />
        </>
      )}
    </>
  );
}

function Rows({ head, rows }: { head: string[]; rows: string[][] }) {
  if (rows.length === 0) return null;
  return (
    <table className="table" style={{ marginBottom: 16 }}>
      <thead>
        <tr>
          {head.map((x) => (
            <th key={x}>{x}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`${r.join('|')}${String(i)}`}>
            {r.map((c, j) => (
              <td key={head[j]}>{c}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ShareCard({ names }: { names: boolean }) {
  const [who, setWho] = useState('');
  const [days, setDays] = useState('30');
  const [made, setMade] = useState<{ link: FileLink; live: boolean } | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => {
    setMade(null);
  }, [who, names]);
  return (
    <Card title="Give it to somebody">
      <p className="muted">
        The PDF has{' '}
        {names
          ? 'the names of your customers in it'
          : 'letters instead of the names of your customers'}
        . SAM keeps it with the person you choose and makes a private link that stops working by
        itself. On that person’s page you see each time it was opened, and you can switch it off.
      </p>
      <ActionButton
        label="Download the PDF"
        run={() => downloadFrom('handoverPdf', { names }, 'about-the-business.pdf')}
      />
      <h3>Who is it for?</h3>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            setMade(
              await call('shareHandover', { share: { contactId: who, names, days: Number(days) } }),
            );
          });
        }}
      >
        <RecordPicker type="contact" label="Buyer or broker" value={who} onChange={setWho} />
        <Field label="The link works for">
          <select
            value={days}
            onChange={(e) => {
              setDays(e.target.value);
            }}
          >
            <option value="7">1 week</option>
            <option value="30">30 days</option>
            <option value="90">90 days</option>
          </select>
        </Field>
        <button type="submit" className="primary" disabled={busy || who === ''}>
          Make a private link
        </button>
      </form>
      <ErrorNote error={error} />
      {made === null ? null : (
        <div role="status">
          {made.link.url === null ? (
            <p>The PDF is saved. The link works once your online relay is connected.</p>
          ) : (
            <CopyBox
              label={`Private link, until ${day(made.link.expiresAt)}`}
              value={made.link.url}
            />
          )}
          <p>
            <a href={`#/contacts/${who}`}>See who opened it</a>
          </p>
        </div>
      )}
    </Card>
  );
}

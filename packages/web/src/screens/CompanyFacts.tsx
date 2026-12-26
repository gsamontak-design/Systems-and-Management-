import { useState } from 'react';
import { call, day, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
type Place = 'gleif' | 'companies_house' | 'website';

interface Facts {
  found: {
    id: string;
    kind: string;
    label: string;
    value: string;
    source: string;
    sourceUrl: string;
    foundAt: string;
    has: string | null;
  }[];
  kept: { id: string; label: string; value: string; source: string; at: string }[];
  sends: { name: string; website: string | null };
  hasHouseKey: boolean;
}
interface Entry {
  source: 'gleif' | 'companies_house';
  id: string;
  name: string;
  status: string;
  address: string | null;
  postcode: string | null;
  country: string | null;
  url: string;
}
interface LookedUp {
  choose: Entry[];
  notes: string[];
}

/** An outside page, opened without telling it where you came from. */
export function Outside({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** Missing details of a company, from open registers and its own website. */
export function CompanyFactsCard({
  id,
  can,
  version,
  changed,
}: {
  id: string;
  can: Can;
  /** Changes when the company does. */
  version: unknown;
  changed: () => void;
}) {
  const data = useLoad<Facts>('companyFacts', { id }, [version]);
  const [open, setOpen] = useState(false);
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [out, setOut] = useState<LookedUp | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const action = useAction();
  const f = data.data;
  if (f === null) return data.error === null ? null : <ErrorNote error={data.error} />;
  const options: { id: Place; ready: boolean; label: string; sends: string }[] = [
    {
      id: 'gleif',
      ready: true,
      label: 'GLEIF, the free worldwide register',
      sends: `the name “${f.sends.name}”`,
    },
    {
      id: 'companies_house',
      ready: f.hasHouseKey,
      label: 'Companies House, the UK register',
      sends: f.hasHouseKey
        ? `the name “${f.sends.name}”`
        : 'nothing: it needs your own free key first',
    },
    {
      id: 'website',
      ready: f.sends.website !== null,
      label: 'Their own website',
      sends:
        f.sends.website === null
          ? 'nothing: SAM does not know their website'
          : `a visit to ${f.sends.website}`,
    },
  ];
  const chosen = places ?? options.filter((o) => o.ready).map((o) => o.id);
  const look = (input: Record<string, unknown>) =>
    action.run(async () => {
      setOut(await call<LookedUp>('lookUpCompany', { id, ...input }));
      setPicked([]);
      data.reload();
    });
  const news = f.found.filter((x) => x.value !== x.has);
  return (
    <Card
      title="Company details from open sources"
      actions={
        can('lookUpCompany') ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => {
              setOpen(!open);
            }}
          >
            Look it up
          </button>
        ) : undefined
      }
    >
      {f.kept.length === 0 ? null : (
        <dl className="details">
          {f.kept.map((k) => (
            <div key={k.id} className="contents">
              <dt>{k.label}</dt>
              <dd>
                {k.value}{' '}
                <span className="muted small">
                  {k.source}, {day(k.at)}
                </span>{' '}
                {can('dropCompanyFact') ? (
                  <ActionButton
                    label={`Forget ${k.label.toLowerCase()}`}
                    run={() => call('dropCompanyFact', { id: k.id })}
                    done={data.reload}
                  />
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {open ? (
        <form
          className="web-check"
          onSubmit={(e) => {
            e.preventDefault();
            void look({ in: chosen });
          }}
        >
          <p className="muted">
            SAM asks the places you tick for facts about the company, never about its people. This
            is all that goes out:
          </p>
          <ul className="plain">
            {options.map((o) => (
              <li key={o.id}>
                <label className="row">
                  <input
                    type="checkbox"
                    disabled={!o.ready}
                    checked={o.ready && chosen.includes(o.id)}
                    onChange={(e) => {
                      setPlaces(
                        e.target.checked ? [...chosen, o.id] : chosen.filter((x) => x !== o.id),
                      );
                    }}
                  />
                  <span>
                    {o.label} <span className="muted small">gets {o.sends}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy || chosen.length === 0}>
              {action.busy ? 'Looking…' : 'Send this and look'}
            </button>
            {f.hasHouseKey ? null : <a href="#/new-business">Add a free key for Companies House</a>}
          </div>
        </form>
      ) : null}
      <ErrorNote error={action.error} />
      {out?.notes.map((n) => (
        <p key={n} role="note">
          {n}
        </p>
      ))}
      {out === null || out.choose.length === 0 ? null : (
        <>
          <h3>Which one is it?</h3>
          <ul className="plain">
            {out.choose.map((c) => (
              <li key={`${c.source} ${c.id}`} className="row spread">
                <span>
                  <Outside href={c.url}>{c.name}</Outside>{' '}
                  <span className="muted small">
                    {[c.address, c.postcode, c.country, c.status]
                      .filter((x) => x !== null)
                      .join(', ')}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={action.busy}
                  aria-label={`${c.name} is the one`}
                  onClick={() => {
                    void look({ in: [c.source], pick: { source: c.source, id: c.id } });
                  }}
                >
                  This one
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {f.found.length === 0 ? (
        f.kept.length > 0 || open ? null : (
          <Empty>Nothing looked up yet.</Empty>
        )
      ) : news.length === 0 ? (
        <p className="muted">Everything that was found is the same as what SAM has.</p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              await call('takeCompanyFacts', { id, facts: picked });
              setPicked([]);
              data.reload();
              changed();
            });
          }}
        >
          <h3>Found, and not the same as in SAM</h3>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>Detail</th>
                  <th>Found</th>
                  <th>SAM has</th>
                  <th>Where and when</th>
                </tr>
              </thead>
              <tbody>
                {news.map((x) => (
                  <tr key={x.id}>
                    <td>{x.label}</td>
                    <td>
                      <label className="row">
                        {can('takeCompanyFacts') ? (
                          <input
                            type="checkbox"
                            aria-label={`Take over ${x.label.toLowerCase()} from ${x.source}`}
                            checked={picked.includes(x.id)}
                            onChange={(e) => {
                              // Of two for the same detail, the one ticked last counts.
                              const others = picked.filter(
                                (p) => news.find((n) => n.id === p)?.kind !== x.kind,
                              );
                              setPicked(e.target.checked ? [...others, x.id] : others);
                            }}
                          />
                        ) : null}
                        <span>{x.value}</span>
                      </label>
                    </td>
                    <td className="muted">{x.has ?? 'nothing'}</td>
                    <td>
                      <Outside href={x.sourceUrl}>{x.source}</Outside>{' '}
                      <span className="muted small">{day(x.foundAt)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {can('takeCompanyFacts') ? (
            <button type="submit" className="primary" disabled={action.busy || picked.length === 0}>
              Take over what I ticked
            </button>
          ) : null}
        </form>
      )}
    </Card>
  );
}

interface Watching {
  watch: {
    register: boolean;
    pageUrl: string | null;
    visits: boolean;
    checkedAt: string | null;
    problem: string | null;
    stoppedAt: string | null;
  } | null;
  signals: {
    id: string;
    says: string;
    lines: string[];
    source: string;
    url: string | null;
    at: string;
  }[];
  inRegister: boolean;
}

/** Reasons to get in touch: what changed at a company someone chose to watch. */
export function CompanyWatchCard({ id, can, version }: { id: string; can: Can; version: unknown }) {
  const data = useLoad<Watching>('companyWatch', { id }, [version]);
  const [editing, setEditing] = useState(false);
  const d = data.data;
  if (d === null) return data.error === null ? null : <ErrorNote error={data.error} />;
  const w = d.watch;
  const what = [
    ...(w?.register === true ? ['the company register'] : []),
    ...(w?.pageUrl == null ? [] : [w.pageUrl]),
    ...(w?.visits === true ? ['visits to your website'] : []),
  ];
  return (
    <Card
      title="Reasons to get in touch"
      actions={
        can('watchCompany') ? (
          <button
            type="button"
            aria-expanded={editing}
            onClick={() => {
              setEditing(!editing);
            }}
          >
            {w === null ? 'Watch this company' : 'Change what is watched'}
          </button>
        ) : undefined
      }
    >
      {w === null ? (
        <p className="muted">
          SAM is not watching this company. When you ask it to, it looks once a day and tells you
          what changed.
        </p>
      ) : (
        <p>
          {w.stoppedAt === null ? (
            <Badge tone="good">Watching</Badge>
          ) : (
            <Badge tone="warn">Stopped</Badge>
          )}{' '}
          {what.join(', ')}.{' '}
          <span className="muted small">
            {w.checkedAt === null
              ? 'First look within a few minutes.'
              : `Last look ${when(w.checkedAt)}.`}
          </span>
        </p>
      )}
      {w?.problem == null ? null : (
        <p role="note">
          {w.stoppedAt === null
            ? 'The last look did not work: '
            : 'SAM stopped, because it did not work several times: '}
          {w.problem}. {w.stoppedAt === null ? null : 'Save your choice again to start again.'}
        </p>
      )}
      {editing ? (
        <WatchForm
          key={JSON.stringify(w)}
          id={id}
          watching={d}
          done={() => {
            setEditing(false);
            data.reload();
          }}
        />
      ) : null}
      {d.signals.length === 0 ? (
        w === null ? null : (
          <Empty>Nothing has changed yet.</Empty>
        )
      ) : (
        <ul className="plain">
          {d.signals.map((s) => (
            <li key={s.id}>
              <span className="muted small">{when(s.at)}</span> {s.says}{' '}
              <span className="small">
                {s.url === null ? s.source : <Outside href={s.url}>{s.source}</Outside>}
              </span>
              {s.lines.length === 0 ? null : (
                <ul>
                  {s.lines.map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function WatchForm({ id, watching, done }: { id: string; watching: Watching; done: () => void }) {
  const w = watching.watch;
  const [register, setRegister] = useState(w?.register ?? false);
  const [visits, setVisits] = useState(w?.visits ?? false);
  const [page, setPage] = useState(w?.pageUrl ?? '');
  const action = useAction();
  return (
    <form
      className="web-check"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await call('watchCompany', { id, register, visits, page });
          done();
        });
      }}
    >
      <label className="row">
        <input
          type="checkbox"
          checked={register}
          disabled={!watching.inRegister && !register}
          onChange={(e) => {
            setRegister(e.target.checked);
          }}
        />
        <span>
          Its entry in the company register: name, address, whether it is still going, and new
          papers (papers only for UK companies)
          {watching.inRegister ? null : (
            <span className="muted small"> Look it up above first, so SAM knows the entry.</span>
          )}
        </span>
      </label>
      <label className="row">
        <input
          type="checkbox"
          checked={visits}
          onChange={(e) => {
            setVisits(e.target.checked);
          }}
        />
        <span>Visits to your own website by people you know from there</span>
      </label>
      <Field label="A page to watch for changes, such as their news or jobs page (or leave empty)">
        <input
          value={page}
          maxLength={500}
          onChange={(e) => {
            setPage(e.target.value);
          }}
        />
      </Field>
      <p className="muted small">
        Changes show here and in Notifications. In Automations, start with “company.signal” to do
        something with them: it runs for the person there you last heard from. Untick everything to
        stop watching.
      </p>
      <button type="submit" className="primary" disabled={action.busy}>
        Save what to watch
      </button>
      <ErrorNote error={action.error} />
    </form>
  );
}

interface OnWebsite {
  companies: {
    id: string | null;
    name: string;
    visits: number;
    lastAt: string;
    pages: { url: string; title: string | null; times: number; lastAt: string }[];
    people: { id: string; name: string; via: string }[];
  }[];
  noCompany: number;
  nameless: number;
}

/** Which companies looked at the business's own website; of one company on its own page. */
export function OnWebsiteCard({ companyId }: { companyId?: string }) {
  const [days, setDays] = useState(30);
  const data = useLoad<OnWebsite>('companiesOnWebsite', {
    days,
    ...(companyId === undefined ? {} : { companyId }),
  });
  const d = data.data;
  if (companyId !== undefined && (d === null || d.companies.length === 0)) return null;
  return (
    <Card title={companyId === undefined ? 'Companies on your website' : 'On your website'}>
      {companyId !== undefined ? null : (
        <>
          <p className="muted">
            Visitors who agreed to be counted and told you who they are, for example in a form or a
            booking, and people who opened a link to your website in your email. SAM cannot tell
            which company anyone else is from. Other programs guess that from the connection; SAM
            does not guess, and does not keep where a connection comes from.
          </p>
          <Field label="How far back">
            <select
              value={days}
              onChange={(e) => {
                setDays(Number(e.target.value));
              }}
            >
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={365}>Last 12 months</option>
            </select>
          </Field>
        </>
      )}
      <ErrorNote error={data.error} />
      {d === null ? null : d.companies.length === 0 ? (
        <Empty>No company has shown itself in this time.</Empty>
      ) : (
        <ul className="plain">
          {d.companies.map((c) => (
            <li key={c.id ?? c.name}>
              {companyId !== undefined ? null : c.id === null ? (
                <strong>{c.name}</strong>
              ) : (
                <a href={`#/companies/${c.id}`}>{c.name}</a>
              )}{' '}
              <span className="muted small">
                {c.visits} {c.visits === 1 ? 'page view' : 'page views'}, last {when(c.lastAt)}
              </span>
              <ul>
                {c.pages.slice(0, 10).map((p) => (
                  <li key={p.url}>
                    <Outside href={p.url}>{p.title ?? p.url}</Outside>{' '}
                    <span className="muted small">
                      {p.times === 1 ? 'once' : `${String(p.times)} times`}, last {when(p.lastAt)}
                    </span>
                  </li>
                ))}
              </ul>
              {c.people.map((p) => (
                <div key={p.id}>
                  <a href={`#/contacts/${p.id}`}>{p.name}</a>{' '}
                  <span className="muted small">{p.via}</span>
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      {d === null || companyId !== undefined || d.noCompany + d.nameless === 0 ? null : (
        <p className="muted small">
          Not shown: {d.nameless} page views by visitors who did not say who they are, and{' '}
          {d.noCompany} by people without a company, for example with a private email address.
        </p>
      )}
    </Card>
  );
}

/** The business's own key for the UK register: free, and never shown again. */
export function HouseKeyCard({ hasKey, saved }: { hasKey: boolean; saved: () => void }) {
  return (
    <Card title="Companies House, the UK register">
      {hasKey ? (
        <div className="row spread">
          <span>Your key is saved.</span>
          <ActionButton label="Forget the key" run={() => call('saveHouseKey')} done={saved} />
        </div>
      ) : (
        <>
          <p>
            Companies House lists every UK company, and lets programs look in it for free with a key
            of your own.
          </p>
          <ol>
            <li>
              Open the{' '}
              <Outside href="https://developer.company-information.service.gov.uk/">
                Companies House page for developers
              </Outside>{' '}
              and register or sign in.
            </li>
            <li>Create an application there. Choose the live one, not the one for testing.</li>
            <li>In that application, create a new key of the kind called REST.</li>
            <li>Copy the key and paste it here.</li>
          </ol>
          <SpecForm
            specs={[{ key: 'key', label: 'Companies House key', type: 'password', required: true }]}
            submit="Save the key"
            onSubmit={async (v) => {
              await call('saveHouseKey', v);
              saved();
            }}
          />
        </>
      )}
    </Card>
  );
}

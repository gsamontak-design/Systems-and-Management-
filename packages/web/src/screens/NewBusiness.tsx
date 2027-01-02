import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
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
import { HouseKeyCard, Outside } from './CompanyFacts.js';
import { ContactTabs } from './ContactTools.js';

type Can = (op: string) => boolean;

interface Country {
  code: string;
  name: string;
  rule: 'consent' | 'allowed' | 'unknown';
}
interface Prospect {
  id: string;
  name: string;
  website: string | null;
  number: string | null;
  address: string | null;
  country: string | null;
  industry: string | null;
  phone: string | null;
  email: string | null;
  about: { says: string; words: string; url: string }[];
  fits: string | null;
  subject: string | null;
  body: string | null;
  note: string | null;
  readAt: string | null;
  companyId: string | null;
  contactId: string | null;
  sentAt: string | null;
}
interface All {
  idea: string;
  hasHouseKey: boolean;
  kinds: { id: string; name: string }[];
  countries: Country[];
  mapServer: string | null;
  list: Prospect[];
}
type Where = 'companies_house' | 'france' | 'map';
interface Found {
  source: Where;
  number: string;
  name: string;
  address: string | null;
  postcode: string | null;
  industry: string | null;
  country: string | null;
  website: string | null;
  phone: string | null;
  email: string | null;
  url: string;
  skip: string | null;
}

/** Finding companies that may become customers, and writing to one at a time. */
export function NewBusiness({ can }: { can: Can }) {
  const data = useLoad<All>('findBusiness');
  const d = data.data;
  return (
    <>
      <Header title="Find new business" />
      <ContactTabs current="new-business" can={can} />
      <ErrorNote error={data.error} />
      {d === null ? (
        data.error === null ? (
          <Loading what="your list" />
        ) : null
      ) : (
        <>
          {can('saveGoodCustomer') ? <GoodCustomer key={d.idea} idea={d.idea} /> : null}
          {can('searchBusinesses') ? <SearchCard all={d} can={can} changed={data.reload} /> : null}
          {can('saveHouseKey') ? <HouseKeyCard hasKey={d.hasHouseKey} saved={data.reload} /> : null}
          {can('addProspects') ? <TypedCard added={data.reload} /> : null}
          <Card title={`Your list (${String(d.list.length)})`}>
            {d.list.length === 0 ? (
              <Empty>No companies on your list yet.</Empty>
            ) : (
              d.list.map((p) => (
                <ProspectRow
                  key={p.id}
                  p={p}
                  countries={d.countries}
                  can={can}
                  changed={data.reload}
                />
              ))
            )}
          </Card>
        </>
      )}
    </>
  );
}

function GoodCustomer({ idea }: { idea: string }) {
  const [text, setText] = useState(idea);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  return (
    <Card title="Who makes a good customer?">
      <form
        className="web-check"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            await call('saveGoodCustomer', { text });
            setSaved(true);
          });
        }}
      >
        <Field label="In your own words: what you sell, and to whom">
          <textarea
            rows={3}
            maxLength={1000}
            value={text}
            placeholder="We mill flour. Small bakeries within an hour’s drive suit us best."
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
          />
        </Field>
        <div className="row">
          <button type="submit" disabled={action.busy || text === idea}>
            Save the description
          </button>
          {saved ? <span role="status">Saved.</span> : null}
        </div>
        <ErrorNote error={action.error} />
      </form>
    </Card>
  );
}

/** What was put on the list, and what was left out and why. */
function AddedNote({ result }: { result: { added: number; skipped: string[] } | null }) {
  if (result === null) return null;
  return (
    <div role="status">
      <p>
        {result.added} {result.added === 1 ? 'company' : 'companies'} added to your list.
      </p>
      {result.skipped.length === 0 ? null : (
        <ul>
          {result.skipped.map((s) => (
            <li key={s}>Left out: {s}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

const PLACES: Record<Where, { name: string; about: string }> = {
  map: {
    name: 'Any country, on the open map',
    about:
      'The town goes to OpenStreetMap, and the kind of business and the words you type to its free search. Volunteers make this map, so some businesses are missing, and it allows ten searches a day.',
  },
  companies_house: {
    name: 'United Kingdom, in Companies House',
    about:
      'Only the kind of business, the town and the words you type go to Companies House. It lists UK companies only, at their registered address, which can be their accountant’s.',
  },
  france: {
    name: 'France, in the French register',
    about:
      'Only the kind of business, the town and the words you type go to the French register. It lists firms in France, and SAM leaves out people in business alone.',
  },
};

function SearchCard({ all, can, changed }: { all: All; can: Can; changed: () => void }) {
  const { kinds, countries, hasHouseKey } = all;
  const [chosen, setChosen] = useState<Where | null>(null);
  const [country, setCountry] = useState('');
  const where = chosen ?? (hasHouseKey ? 'companies_house' : 'map');
  const [kind, setKind] = useState('');
  const [town, setTown] = useState('');
  const [words, setWords] = useState('');
  const [found, setFound] = useState<{
    found: Found[];
    more: boolean;
    place: string | null;
  } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [result, setResult] = useState<{ added: number; skipped: string[] } | null>(null);
  const action = useAction();
  return (
    <Card title="Search for companies">
      <p className="muted">{PLACES[where].about}</p>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            setFound(await call('searchBusinesses', { where, country, kind, town, words }));
            setPicked([]);
            setResult(null);
          });
        }}
      >
        <Field label="Where to look">
          <select
            value={where}
            onChange={(e) => {
              setChosen(e.target.value as Where);
              setFound(null);
            }}
          >
            {Object.entries(PLACES).map(([id, p]) => (
              <option key={id} value={id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        {where === 'map' ? (
          <Field label="Country">
            <select
              required
              value={country}
              onChange={(e) => {
                setCountry(e.target.value);
              }}
            >
              <option value="">Choose…</option>
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Kind of business">
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
            }}
          >
            <option value="">Any kind</option>
            {kinds.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Town">
          <input
            value={town}
            required={where === 'map'}
            maxLength={100}
            onChange={(e) => {
              setTown(e.target.value);
            }}
          />
        </Field>
        <Field label="Words in the name">
          <input
            value={words}
            maxLength={100}
            onChange={(e) => {
              setWords(e.target.value);
            }}
          />
        </Field>
        <div className="row">
          <button
            type="submit"
            disabled={action.busy || (where === 'companies_house' && !hasHouseKey)}
          >
            {action.busy
              ? 'Searching…'
              : where === 'map'
                ? 'Search the map'
                : 'Search the register'}
          </button>
          {where === 'companies_house' && !hasHouseKey ? (
            <span className="muted small">Save your free key below first.</span>
          ) : null}
        </div>
      </form>
      <ErrorNote error={action.error} />
      {found?.place == null ? null : (
        <p className="muted small">
          Looked in {found.place}. Map data ©{' '}
          <Outside href="https://www.openstreetmap.org/copyright">
            OpenStreetMap contributors
          </Outside>
          .
        </p>
      )}
      {found === null ? null : found.found.length === 0 ? (
        <Empty>Nothing was found. Try another town or kind.</Empty>
      ) : (
        <>
          <ul className="plain">
            {found.found.map((f) => (
              <li key={f.number}>
                <label className="row">
                  <input
                    type="checkbox"
                    aria-label={`Pick ${f.name}`}
                    disabled={f.skip !== null}
                    checked={picked.includes(f.number)}
                    onChange={(e) => {
                      setPicked(
                        e.target.checked
                          ? [...picked, f.number]
                          : picked.filter((n) => n !== f.number),
                      );
                    }}
                  />
                  <span>
                    <Outside href={f.url}>{f.name}</Outside>{' '}
                    <span className="muted small">
                      {[f.industry, f.address, f.postcode].filter((x) => x !== null).join(', ')}
                    </span>{' '}
                    {f.website === null ? null : <Outside href={f.website}>Website</Outside>}{' '}
                    {f.skip === null ? null : <Badge>{f.skip}</Badge>}
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {found.more ? (
            <p className="muted small">There are more. Narrow the search to see others.</p>
          ) : null}
          <button
            type="button"
            className="primary"
            disabled={action.busy || picked.length === 0}
            onClick={() => {
              void action.run(async () => {
                const chosen = found.found
                  .filter((f) => picked.includes(f.number))
                  .map(({ url: _, skip: __, ...company }) => company);
                setResult(await call('addProspects', { picked: chosen }));
                setFound(null);
                changed();
              });
            }}
          >
            Add what I picked to my list
          </button>
        </>
      )}
      <AddedNote result={result} />
      {where === 'map' && can('saveMapSearch') ? (
        <MapServer key={all.mapServer} url={all.mapServer} saved={changed} />
      ) : null}
    </Card>
  );
}

/** The free search is shared with the whole world: a busy firm can pay for one of its own. */
function MapServer({ url, saved }: { url: string | null; saved: () => void }) {
  const [typed, setTyped] = useState(url ?? '');
  const action = useAction();
  return (
    <details>
      <summary>Use a map search of your own</summary>
      <form
        className="web-check"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            await call('saveMapSearch', { url: typed.trim() });
            saved();
          });
        }}
      >
        <p className="muted small">
          For more than ten searches a day. It must be a service of the kind called Overpass, which
          some map companies sell. Leave it empty to use the free one.
        </p>
        <Field label="Its web address">
          <input
            type="url"
            value={typed}
            maxLength={500}
            placeholder="https://"
            onChange={(e) => {
              setTyped(e.target.value);
            }}
          />
        </Field>
        <button type="submit" disabled={action.busy || typed === (url ?? '')}>
          Save the address
        </button>
        <ErrorNote error={action.error} />
      </form>
    </details>
  );
}

function TypedCard({ added }: { added: () => void }) {
  const [typed, setTyped] = useState('');
  const [result, setResult] = useState<{ added: number; skipped: string[] } | null>(null);
  const action = useAction();
  return (
    <Card title="Or type companies you know of">
      <form
        className="web-check"
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(async () => {
            setResult(await call('addProspects', { typed }));
            setTyped('');
            added();
          });
        }}
      >
        <Field label="One on each line: a name, a website, or both with a comma between">
          <textarea
            rows={4}
            value={typed}
            placeholder={'Rose Bakery, rosebakery.example'}
            onChange={(e) => {
              setTyped(e.target.value);
            }}
          />
        </Field>
        <button type="submit" disabled={action.busy || typed.trim() === ''}>
          Add these to my list
        </button>
        <ErrorNote error={action.error} />
        <AddedNote result={result} />
      </form>
    </Card>
  );
}

function ProspectRow({
  p,
  countries,
  can,
  changed,
}: {
  p: Prospect;
  countries: Country[];
  can: Can;
  changed: () => void;
}) {
  const [website, setWebsite] = useState(p.website ?? '');
  const action = useAction();
  return (
    <details className="prospect">
      <summary>
        <strong>{p.name}</strong>{' '}
        <span className="muted small">
          {[p.industry, p.address, p.country].filter((x) => x !== null).join(', ')}
        </span>{' '}
        {p.sentAt !== null ? (
          <Badge tone="good">Message sent</Badge>
        ) : p.companyId !== null ? (
          <Badge>In SAM</Badge>
        ) : p.readAt !== null ? (
          <Badge>Website read</Badge>
        ) : null}
      </summary>
      {can('readProspect') && p.sentAt === null ? (
        <form
          className="web-check"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              await call('updateProspect', { id: p.id, website });
              await call('readProspect', { id: p.id });
              changed();
            });
          }}
        >
          <Field label={`Website of ${p.name}`}>
            <input
              required
              value={website}
              maxLength={500}
              onChange={(e) => {
                setWebsite(e.target.value);
              }}
            />
          </Field>
          <button type="submit" disabled={action.busy}>
            {action.busy ? 'Reading…' : p.readAt === null ? 'Read their website' : 'Read it again'}
          </button>
          <ErrorNote error={action.error} />
        </form>
      ) : null}
      {p.note === null ? null : <p role="note">{p.note}</p>}
      {p.about.length === 0 ? null : (
        <>
          <h3>What they do</h3>
          <ul>
            {p.about.map((a) => (
              <li key={a.says}>
                {a.says}{' '}
                <span className="muted small">
                  Their website says “{a.words}”. <Outside href={a.url}>Open the page</Outside>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {p.fits === null ? null : (
        <>
          <h3>Why they may fit</h3>
          <p>
            {p.fits} <span className="muted small">Written by the AI, from your description.</span>
          </p>
        </>
      )}
      {p.phone === null ? null : <p>General phone: {p.phone}</p>}
      {p.sentAt !== null ? (
        <p>
          The first message went to {p.email ?? 'an address that is erased now'} on {when(p.sentAt)}
          .
        </p>
      ) : can('sendFirstMessage') && can('updateProspect') ? (
        <FirstMessage
          key={`${p.readAt ?? ''} ${p.email ?? ''}`}
          p={p}
          countries={countries}
          can={can}
          changed={changed}
        />
      ) : null}
      <div className="row">
        {p.companyId !== null ? <a href={`#/companies/${p.companyId}`}>Open in SAM</a> : null}
        {can('prospectToSam') &&
        (p.companyId === null || (p.email !== null && p.contactId === null)) ? (
          <ActionButton
            label="Add to SAM"
            run={() => call('prospectToSam', { id: p.id })}
            done={changed}
          />
        ) : null}
        {can('removeProspect') ? (
          <ActionButton
            label="Take off this list"
            confirm={`Take ${p.name} off this list?`}
            run={() => call('removeProspect', { id: p.id })}
            done={changed}
          />
        ) : null}
      </div>
    </details>
  );
}

const RULES: Record<Country['rule'], string> = {
  consent:
    'Here a company has to agree before it gets advertising by email, also at a general address. SAM only sends when such a yes is saved.',
  allowed:
    'As far as SAM knows, one message to a general business address needs no yes here first. It must say who you are and how to say no, which SAM adds. This is for companies: someone in business alone, or a partnership, often counts as a private person who has to agree first. Rules change, and some countries keep a list of companies that want no advertising.',
  unknown: 'SAM does not know the rules here. Check them yourself before you send anything.',
};

function FirstMessage({
  p,
  countries,
  can,
  changed,
}: {
  p: Prospect;
  countries: Country[];
  can: Can;
  changed: () => void;
}) {
  const [email, setEmail] = useState(p.email ?? '');
  const [subject, setSubject] = useState(p.subject ?? '');
  const [body, setBody] = useState(p.body ?? '');
  const [country, setCountry] = useState('');
  const [checked, setChecked] = useState(false);
  const [saved, setSaved] = useState(false);
  const action = useAction();
  const rule = countries.find((c) => c.code === country)?.rule;
  const save = () => call('updateProspect', { id: p.id, email, subject, body });
  const typing = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setSaved(false);
  };
  return (
    <form
      className="web-check"
      onSubmit={(e) => {
        e.preventDefault();
        if (!window.confirm(`Send this message to ${email} now?`)) return;
        void action.run(async () => {
          await save();
          await call('sendFirstMessage', { id: p.id, country, checked });
          changed();
        });
      }}
    >
      <h3>First message</h3>
      <p className="muted small">
        A draft for you to read and change. SAM never sends it by itself.
      </p>
      <Field label="To (a general address, such as info@)">
        <input type="email" required value={email} maxLength={254} onChange={typing(setEmail)} />
      </Field>
      <Field label="Subject">
        <input required value={subject} maxLength={200} onChange={typing(setSubject)} />
      </Field>
      <Field label="Message">
        <textarea required rows={8} value={body} maxLength={10_000} onChange={typing(setBody)} />
      </Field>
      <Field label="Which country is the company in?">
        <select
          required
          value={country}
          onChange={(e) => {
            setCountry(e.target.value);
            setChecked(false);
          }}
        >
          <option value="">Choose…</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>
              {c.name}
            </option>
          ))}
        </select>
      </Field>
      {rule === undefined ? null : (
        <p role="note">
          {RULES[rule]}{' '}
          {rule !== 'consent' ? null : p.contactId === null ? (
            'Add the company to SAM first; you can save their yes there.'
          ) : (
            <a href={`#/contacts/${p.contactId}`}>Open them to save a yes</a>
          )}
        </p>
      )}
      {rule === 'unknown' ? (
        <label className="row">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => {
              setChecked(e.target.checked);
            }}
          />
          I checked the rules, and may send this
        </label>
      ) : null}
      <div className="row">
        <button
          type="button"
          disabled={action.busy}
          onClick={() => {
            void action.run(async () => {
              await save();
              setSaved(true);
            });
          }}
        >
          Save the draft
        </button>
        <button type="submit" className="primary" disabled={action.busy}>
          Send this message
        </button>
        {saved ? <span role="status">Draft saved.</span> : null}
      </div>
      <ErrorNote error={action.error} />
      {can('subscribe') ? null : (
        <p className="muted small">Only a colleague who may change people can save a yes.</p>
      )}
    </form>
  );
}

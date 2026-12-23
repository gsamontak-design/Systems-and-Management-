import { useState } from 'react';
import { call } from '../api.js';
import { distanceText, layOut } from '../mapDrawing.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { ContactTabs } from './ContactTools.js';
import { RECORD_PATHS, RecordPicker } from './RecordPicker.js';

type Can = (op: string) => boolean;
type Placed = 'contact' | 'company';

interface Spot {
  type: Placed;
  id: string;
  name: string;
  lat: number;
  lng: number;
  km: number | null;
}
interface MapData {
  spots: Spot[];
  total: number;
  from: { name: string; lat: number; lng: number } | null;
  unplaced: number;
}

const WIDTH = 360;
const HEIGHT = 260;
const REACH = [2, 5, 10, 25, 50, 100, 250];

/** A plain drawing of who is where: dots, circles for the distance, and no outside map. */
function Drawing({ data }: { data: MapData }) {
  const { points, middle, step, perKm } = layOut(data.spots, data.from, WIDTH, HEIGHT);
  if (data.spots.length === 0) return null;
  return (
    <svg
      className="customer-map"
      viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
      role="img"
      aria-label={
        data.from === null
          ? `Map of ${String(data.spots.length)} customers, north at the top`
          : `Map of who is near ${data.from.name}, north at the top`
      }
    >
      {data.from === null ? (
        <g>
          <line x1={12} x2={12 + step * perKm} y1={HEIGHT - 10} y2={HEIGHT - 10} />
          <text x={12} y={HEIGHT - 15}>
            {distanceText(step)}
          </text>
        </g>
      ) : (
        [1, 2].map((n) => (
          <g key={n}>
            <circle className="ring" cx={middle.x} cy={middle.y} r={n * step * perKm} />
            <text x={middle.x + 3} y={middle.y - n * step * perKm - 3}>
              {distanceText(n * step)}
            </text>
          </g>
        ))
      )}
      {data.spots.map((s, i) => (
        <circle
          key={`${s.type}${s.id}`}
          className={`dot ${s.type}`}
          cx={points[i]?.x}
          cy={points[i]?.y}
          r={5}
        >
          <title>{s.name}</title>
        </circle>
      ))}
      {data.from === null ? null : (
        <circle className="dot from" cx={middle.x} cy={middle.y} r={7}>
          <title>{data.from.name}</title>
        </circle>
      )}
    </svg>
  );
}

function Spots({ data, label }: { data: MapData; label: string }) {
  const shown = data.spots.slice(0, 50);
  return (
    <>
      <ul className="list" aria-label={label}>
        {shown.map((s) => (
          <li key={`${s.type}${s.id}`} className="row between">
            <a href={`#/${RECORD_PATHS[s.type]}/${s.id}`}>{s.name}</a>
            <span className="muted">{s.km === null ? '' : distanceText(s.km)}</span>
          </li>
        ))}
      </ul>
      {data.total > shown.length ? (
        <p className="muted">
          {`Showing ${data.from === null ? 'the first' : 'the closest'} ${String(shown.length)} of ${String(data.total)}.`}
        </p>
      ) : null}
    </>
  );
}

function Reach({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="How far">
      <select
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        {REACH.map((km) => (
          <option key={km} value={km}>
            Within {distanceText(km)}
          </option>
        ))}
        <option value="">Any distance</option>
      </select>
    </Field>
  );
}

/** Everyone who has a place, and who is near a person, a company or a spot. */
export function CustomerMap({ can }: { can: Can }) {
  const [near, setNear] = useState<'all' | Placed | 'spot'>('all');
  const [id, setId] = useState('');
  const [typed, setTyped] = useState('');
  const [spot, setSpot] = useState('');
  const [within, setWithin] = useState('25');
  const [who, setWho] = useState('');
  const from = near === 'spot' ? spot : id === '' || near === 'all' ? '' : { type: near, id };
  const ready = near === 'all' || from !== '';
  const data = useLoad<MapData>(ready ? 'customerMap' : null, {
    ...(who === '' ? {} : { type: who }),
    ...(near === 'all'
      ? {}
      : { near: from, ...(within === '' ? {} : { withinKm: Number(within) }) }),
  });
  return (
    <>
      <Header title="Map of customers" />
      <ContactTabs current="map" can={can} />
      <Card title="Who is where">
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            setSpot(typed.trim());
          }}
        >
          <Field label="Show">
            <select
              value={who}
              onChange={(e) => {
                setWho(e.target.value);
              }}
            >
              <option value="">People and companies</option>
              <option value="contact">People</option>
              <option value="company">Companies</option>
            </select>
          </Field>
          <Field label="Near">
            <select
              value={near}
              onChange={(e) => {
                setNear(e.target.value as typeof near);
                setId('');
              }}
            >
              <option value="all">Everywhere</option>
              <option value="contact">A person</option>
              <option value="company">A company</option>
              <option value="spot">A place I type in</option>
            </select>
          </Field>
          {near === 'all' ? null : <Reach value={within} onChange={setWithin} />}
          {near === 'contact' || near === 'company' ? (
            <div className="wide">
              <RecordPicker
                key={near}
                type={near}
                label={near === 'contact' ? 'Near which person' : 'Near which company'}
                value={id}
                onChange={setId}
              />
            </div>
          ) : null}
          {near === 'spot' ? (
            <>
              <Field label="Latitude and longitude">
                <input
                  required
                  placeholder="51.5074, -0.1278"
                  value={typed}
                  onChange={(e) => {
                    setTyped(e.target.value);
                  }}
                />
              </Field>
              <div className="row">
                <button type="submit">Look around here</button>
              </div>
            </>
          ) : null}
        </form>
        <ErrorNote error={data.error} />
        {!ready || data.error !== null ? null : data.data === null ? (
          <Loading what="map" />
        ) : (
          <>
            {data.data.spots.length === 0 ? (
              <Empty>
                {near === 'all'
                  ? 'Nobody has a place yet. Type one in on a person’s page, or import latitude and longitude columns.'
                  : 'Nobody is this close. Try a longer distance.'}
              </Empty>
            ) : (
              <>
                <Drawing data={data.data} />
                <p className="muted small map-key">
                  <span className="contact" /> People <span className="company" /> Companies
                  {data.data.from === null ? null : (
                    <>
                      {' '}
                      <span className="from" /> {data.data.from.name}
                    </>
                  )}
                </p>
                <Spots data={data.data} label="On the map" />
              </>
            )}
            {data.data.unplaced === 0 ? null : (
              <p className="muted">{data.data.unplaced} without a place are not shown.</p>
            )}
            <p className="muted small">
              Distances are in a straight line. By road it is usually further.
            </p>
          </>
        )}
      </Card>
      {can('addressLookup') ? <LookupCard can={can} found={data.reload} /> : null}
    </>
  );
}

interface Lookup {
  on: boolean;
  url: string;
  rulesUrl: string;
  waiting: number;
  notFound: number;
  askedToday: number;
  perDay: number;
}

/** The owner's choice to have places found from postcodes by an outside service. */
function LookupCard({ can, found }: { can: Can; found: () => void }) {
  const load = useLoad<Lookup>('addressLookup');
  const [changed, setChanged] = useState<Lookup | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const s = changed ?? load.data;
  if (s === null) return <ErrorNote error={load.error} />;
  const host = new URL(s.url).hostname;
  const save = (change: { on: boolean; url?: string }) =>
    run(async () => {
      setChanged(await call<Lookup>('setAddressLookup', change));
      setUrl(null);
    });
  return (
    <Card title="Find places from postcodes">
      <p>
        {s.on
          ? 'This is on. SAM looks up new postcodes by itself, slowly, while it is open.'
          : 'This is off, and nothing about your customers’ places leaves this computer. Turn it on to have SAM put customers on the map from the postcode, region and country you keep.'}
      </p>
      <ul className="list">
        <li>
          Sent to <strong>{host}</strong>: the postcode, region and country, and nothing else. Never
          a name, email address, phone number or your business’s name. Like any website, the service
          can see your internet address.
        </li>
        <li>
          One address every 20 seconds and at most {s.perDay} a day. Each is asked once and the
          answer kept here.
        </li>
        <li>
          The free OpenStreetMap service is for small numbers of addresses, and may be withdrawn at
          any time. If you have thousands, use a paid service or your own.{' '}
          <a href={s.rulesUrl} target="_blank" rel="noreferrer">
            Read its rules
          </a>{' '}
          first.
        </li>
      </ul>
      {s.on || s.askedToday > 0 ? (
        <p role="status">
          {`${String(s.waiting)} to look up, ${String(s.notFound)} not found, ${String(s.askedToday)} asked in the last day.`}{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              setChanged(null);
              load.reload();
              found();
            }}
          >
            Check again
          </button>
        </p>
      ) : null}
      <ErrorNote error={error} />
      {can('setAddressLookup') ? (
        <>
          <p>
            <button
              type="button"
              className={s.on ? undefined : 'primary'}
              disabled={busy}
              onClick={() => void save({ on: !s.on })}
            >
              {s.on ? 'Turn off' : `Turn on and send postcodes to ${host}`}
            </button>
          </p>
          <details>
            <summary>Use another service</summary>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void save({ on: s.on, url: url ?? s.url });
              }}
            >
              <Field label="Its web address (it must answer like OpenStreetMap’s Nominatim)">
                <input
                  type="url"
                  required
                  value={url ?? s.url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                  }}
                />
              </Field>
              <button type="submit" disabled={busy}>
                Use this one
              </button>
            </form>
          </details>
        </>
      ) : null}
      <p className="muted small">
        Places found this way: ©{' '}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
          OpenStreetMap contributors
        </a>
      </p>
    </Card>
  );
}

const SOURCES = {
  typed: 'typed in',
  import: 'from an import',
  lookup: 'found from the postcode, © OpenStreetMap contributors',
};

/** Where this person or company is, and who is near them. */
export function NearbyCard({ type, id, can }: { type: Placed; id: string; can: Can }) {
  const place = useLoad<{ lat: number; lng: number; source: keyof typeof SOURCES } | null>(
    'place',
    {
      type,
      id,
    },
  );
  const [within, setWithin] = useState('25');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const { busy, error, run } = useAction();
  const p = place.data;
  const near = useLoad<MapData>(
    p === null ? null : 'customerMap',
    { near: { type, id }, limit: 50, ...(within === '' ? {} : { withinKm: Number(within) }) },
    [p?.lat, p?.lng],
  );
  const save = (value: string | null) => call('setPlace', { type, id, text: value });
  return (
    <Card title="Near this customer">
      <ErrorNote error={place.error} />
      {p === null ? (
        <Empty>No place on the map yet.</Empty>
      ) : (
        <>
          <p>
            At {p.lat}, {p.lng} <span className="muted small">({SOURCES[p.source]})</span>
          </p>
          <Reach value={within} onChange={setWithin} />
          <ErrorNote error={near.error} />
          {near.data === null ? null : near.data.spots.length === 0 ? (
            <Empty>Nobody is this close. Try a longer distance.</Empty>
          ) : (
            <>
              <Drawing data={near.data} />
              <Spots data={near.data} label="Near this customer" />
            </>
          )}
        </>
      )}
      {!can('setPlace') ? null : editing ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => save(text)).then((ok) => {
              if (!ok) return;
              setEditing(false);
              place.reload();
            });
          }}
        >
          <Field label="Latitude and longitude (copy them from any map)">
            <input
              required
              placeholder="51.5074, -0.1278"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
          </Field>
          <button type="submit" className="primary" disabled={busy}>
            Save place
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(false);
            }}
          >
            Cancel
          </button>
          <ErrorNote error={error} />
        </form>
      ) : (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setText(p === null ? '' : `${String(p.lat)}, ${String(p.lng)}`);
              setEditing(true);
            }}
          >
            {p === null ? 'Add a place' : 'Change place'}
          </button>
          {p === null ? null : (
            <ActionButton label="Take off the map" run={() => save(null)} done={place.reload} />
          )}
        </div>
      )}
    </Card>
  );
}

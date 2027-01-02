import { HelperCard } from './Helpers.js';
import { BranchPick } from './Branches.js';
import { useRef, useState, type PointerEvent } from 'react';
import { boxTime, call, day, fileFrom, type Ticket } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { distanceText, layOut } from '../mapDrawing.js';
import { OwnerSelect, useTeam, type Team } from '../owners.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { base64 } from './RecordCards.js';
import { SupportTabs } from './Service.js';
import {
  OnMyWay,
  VisitChecklistsCard,
  VisitChecks,
  VisitCost,
  type VisitCheck,
  type VisitLine,
} from './VisitWork.js';

type Can = (op: string) => boolean;

/** core's FieldJob: work at the customer's place. */
export interface Visit {
  id: string;
  title: string;
  details: string | null;
  address: string | null;
  contactId: string | null;
  contactName: string | null;
  contactPhone: string | null;
  companyId: string | null;
  companyName: string | null;
  ticketId: string | null;
  userId: string | null;
  userName: string | null;
  day: string;
  atTime: string | null;
  minutes: number;
  status: 'planned' | 'done' | 'cancelled';
  workDone: string | null;
  signedName: string | null;
  signedDrawing: string | null;
  signedAt: string | null;
  place: { lat: number; lng: number } | null;
  photos: { fileId: string; name: string }[];
  lines: VisitLine[];
  invoiceId: string | null;
  checks: VisitCheck[];
  seriesId: string | null;
  tellCustomer: boolean;
  tellError: string | null;
  onWayAt: string | null;
}

const STATUS: Record<Visit['status'], string> = {
  planned: 'Planned',
  done: 'Done',
  cancelled: 'Cancelled',
};
const today = () => boxTime(new Date()).slice(0, 10);
const who = (v: Visit) => [v.contactName, v.companyName].filter((x) => x !== null).join(', ');

function StatusBadge({ visit: v }: { visit: Visit }) {
  return (
    <Badge tone={v.status === 'done' ? 'good' : 'plain'}>
      {v.signedAt === null ? STATUS[v.status] : 'Done and signed'}
    </Badge>
  );
}

function useFields(team: Team): FieldSpec[] {
  const customer = useCustomerFields();
  return [
    { key: 'title', label: 'What needs doing', required: true },
    { key: 'day', label: 'Day', type: 'date', required: true },
    { key: 'atTime', label: 'Agreed time (empty: any)', placeholder: '09:30' },
    { key: 'minutes', label: 'Minutes', type: 'number' },
    {
      key: 'userId',
      label: 'Who goes',
      type: 'select',
      options: team.members.map((m) => ({ value: m.id, label: m.name })),
    },
    ...customer,
    { key: 'address', label: 'Address (empty: what SAM knows)', wide: true },
    { key: 'details', label: 'Details', type: 'textarea', wide: true },
    {
      key: 'tellCustomer',
      label: 'Message the customer now and the day before',
      type: 'checkbox',
      wide: true,
    },
  ];
}

const REPEAT: FieldSpec[] = [
  {
    key: 'repeat',
    label: 'Repeat (empty: once)',
    type: 'select',
    options: [
      { value: 'week 1', label: 'Every week' },
      { value: 'week 2', label: 'Every 2 weeks' },
      { value: 'week 4', label: 'Every 4 weeks' },
      { value: 'month 1', label: 'Every month' },
      { value: 'month 3', label: 'Every 3 months' },
      { value: 'month 6', label: 'Every 6 months' },
      { value: 'month 12', label: 'Every year' },
    ],
  },
  { key: 'repeatUntil', label: 'Repeat until', type: 'date' },
];

/** The repeat as core takes it; empty when it is planned once. */
function repeatOf(repeat: unknown, until: unknown) {
  if (typeof repeat !== 'string') return {};
  if (until === undefined) throw new Error('Choose until which day the visit repeats.');
  const [unit, every] = repeat.split(' ');
  return { repeat: { unit, every: Number(every), until } };
}

export function Visits({ can }: { can: Can }) {
  const team = useTeam();
  const [on, setOn] = useState(today);
  const [person, setPerson] = useState('');
  const [adding, setAdding] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const list = useLoad<{ jobs: Visit[]; km: number }>('fieldJobs', {
    day: on,
    ...(person === '' ? {} : { userId: person === 'nobody' ? null : person }),
  });
  const driving = useLoad<Drives | null>('visitDrives', {
    day: on,
    ...(person === '' ? {} : { userId: person === 'nobody' ? null : person }),
  });
  const reload = () => {
    list.reload();
    driving.reload();
  };
  const fields = useFields(team);
  const action = useAction();
  const jobs = list.data?.jobs ?? [];
  const placed = jobs.filter((j) => j.place !== null && j.status !== 'cancelled');
  const change = (op: string, ids: string[]) => {
    void action
      .run(async () => {
        const r = await call<{ km: number; withoutPlace: number } | null>(op, { ids });
        setSaid(
          op !== 'planVisitOrder' || r === null
            ? 'Order saved.'
            : r.withoutPlace === 0
              ? 'Order saved. Visits at an agreed time stay in their order.'
              : `Order saved. ${String(r.withoutPlace)} without a place on the map come last: set the place on the customer.`,
        );
      })
      .then(reload);
  };
  const swap = (i: number, by: number) => {
    const ids = jobs.map((j) => j.id);
    const [moved] = ids.splice(i, 1);
    if (moved !== undefined) ids.splice(i + by, 0, moved);
    change('setVisitOrder', ids);
  };
  return (
    <>
      <Header title="Visits">
        <input
          type="date"
          aria-label="Day"
          value={on}
          onChange={(e) => {
            setSaid(null);
            if (e.target.value !== '') setOn(e.target.value);
          }}
        />
        <select
          aria-label="Whose visits"
          value={person}
          onChange={(e) => {
            setSaid(null);
            setPerson(e.target.value);
          }}
        >
          <option value="">Everyone</option>
          <option value="nobody">Nobody yet</option>
          {team.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id === team.meId ? `${m.name} (me)` : m.name}
            </option>
          ))}
        </select>
        {can('createFieldJob') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            Plan a visit
          </button>
        ) : null}
      </Header>
      <SupportTabs current="visits" can={can} />
      {adding ? (
        <Card title="Plan a visit">
          <SpecForm
            key={team.meId}
            specs={[...fields, ...REPEAT]}
            initial={{ day: on, minutes: '60', userId: team.meId ?? '', tellCustomer: true }}
            submit="Save visit"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async ({ repeat, repeatUntil, ...v }) => {
              await call('createFieldJob', {
                job: { userId: null, ...v, ...repeatOf(repeat, repeatUntil) },
              });
              setAdding(false);
              reload();
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={action.error ?? list.error} />
      {list.data === null ? (
        <Loading what="visits" />
      ) : jobs.length === 0 ? (
        <Empty>No visits on this day.</Empty>
      ) : (
        <>
          <ol className="list" aria-label="Visits in order">
            {jobs.map((j, i) => (
              <li key={j.id} className="row between">
                <span>
                  {i + 1}. {j.atTime === null ? '' : `${j.atTime} `}
                  <a href={`#/visits/${j.id}`}>{j.title}</a> <StatusBadge visit={j} />
                  <div className="muted small">
                    {[who(j), j.address, j.userName ?? 'nobody goes yet']
                      .filter((x) => x !== null && x !== '')
                      .join(' · ')}
                  </div>
                  <DriveNote drive={driving.data?.drives.find((d) => d.id === j.id)} visit={j} />
                </span>
                {can('setVisitOrder') ? (
                  <span className="row">
                    <button
                      type="button"
                      aria-label={`${j.title}: earlier`}
                      disabled={i === 0 || action.busy}
                      onClick={() => {
                        swap(i, -1);
                      }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`${j.title}: later`}
                      disabled={i === jobs.length - 1 || action.busy}
                      onClick={() => {
                        swap(i, 1);
                      }}
                    >
                      ↓
                    </button>
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
          {can('planVisitOrder') && jobs.length > 1 ? (
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                change(
                  'planVisitOrder',
                  jobs.map((j) => j.id),
                );
              }}
            >
              Work out a short order
            </button>
          ) : null}
          {said === null ? null : <p role="status">{said}</p>}
          {placed.length < 2 ? null : (
            <>
              <Route visits={placed} />
              <ErrorNote error={driving.error} />
              {driving.data === null ? (
                <p className="muted">
                  {distanceText(list.data.km)} from the first to the last, in straight lines. Roads
                  are longer. SAM works this out on this computer and asks no map service.
                </p>
              ) : (
                <p className="muted">
                  {lengthText(driving.data.minutes)} of driving, {distanceText(driving.data.km)},
                  with the usual traffic. Powered by{' '}
                  <a href="https://www.geoapify.com/" target="_blank" rel="noreferrer">
                    Geoapify
                  </a>
                  .
                </p>
              )}
            </>
          )}
        </>
      )}
      {can('saveMapKey') ? <MapKeyCard saved={driving.reload} /> : null}
      <VisitChecklistsCard can={can} />
    </>
  );
}

interface Drives {
  drives: { id: string; minutes: number; km: number; arrives: string | null; late: number }[];
  minutes: number;
  km: number;
}
const lengthText = (minutes: number) =>
  minutes < 60
    ? `${String(minutes)} min`
    : `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;

/** The drive to a visit, and whether they make it in time. */
function DriveNote({
  drive: d,
  visit,
}: {
  drive: Drives['drives'][number] | undefined;
  visit: Visit;
}) {
  if (d === undefined) return null;
  return (
    <div className="small">
      <span className="muted">
        {lengthText(d.minutes)} drive from the visit before
        {d.arrives === null ? '' : `, there at ${d.arrives}`}
      </span>{' '}
      {d.late === 0 ? null : (
        <Badge tone="bad">
          {lengthText(d.late)} late for {visit.atTime}
        </Badge>
      )}
    </div>
  );
}

/** The owner's own key for real driving times. */
function MapKeyCard({ saved }: { saved: () => void }) {
  const key = useLoad<{ hasKey: boolean }>('mapKey');
  const done = () => {
    key.reload();
    saved();
  };
  return (
    <Card title="Real driving times">
      <ErrorNote error={key.error} />
      {key.data?.hasKey === true ? (
        <div className="row spread">
          <span>
            Your key is saved. Only where the visits are goes to Geoapify, never who is there.
          </span>
          <ActionButton label="Forget the key" run={() => call('saveMapKey')} done={done} />
        </div>
      ) : (
        <details>
          <summary>Use a map service with a free key of your own</summary>
          <p>
            SAM then shows the drive to each visit, orders the day by driving time, and finds times
            someone can really be there. Only where the visits are on the map goes to Geoapify:
            never a name, an address or what the visit is for. Their free account is enough for
            about 80 days of six visits, every day.
          </p>
          <ol>
            <li>
              Open{' '}
              <a href="https://myprojects.geoapify.com/" target="_blank" rel="noreferrer">
                Geoapify
              </a>{' '}
              and make a free account. It asks for no card.
            </li>
            <li>Make a project there, and copy its API key.</li>
            <li>Paste the key here.</li>
          </ol>
          <SpecForm
            specs={[{ key: 'key', label: 'Geoapify key', type: 'password', required: true }]}
            submit="Save the key"
            onSubmit={async (v) => {
              await call('saveMapKey', v);
              done();
            }}
          />
        </details>
      )}
    </Card>
  );
}

/** Times this person can be there that day, to pick from. */
function FindTime({ visit: v, done }: { visit: Visit; done: () => void }) {
  const [found, setFound] = useState<{ times: string[]; drives: boolean } | null>(null);
  const action = useAction();
  return (
    <Card title="Find a time">
      <button
        type="button"
        disabled={action.busy}
        onClick={() => {
          void action.run(async () => {
            setFound(
              await call('visitTimes', {
                day: v.day,
                userId: v.userId,
                minutes: v.minutes,
                contactId: v.contactId,
                companyId: v.companyId,
                exceptId: v.id,
              }),
            );
          });
        }}
      >
        Show when {v.userName ?? 'they'} can be there
      </button>
      <ErrorNote error={action.error} />
      {found === null ? null : found.times.length === 0 ? (
        <p role="status">No time that day. Choose another day or person.</p>
      ) : (
        <>
          <p className="muted">
            {found.drives
              ? 'With the drive from the visit before and to the next one.'
              : 'Without driving time: SAM needs a place on the map for these visits, and a key for a map service.'}
          </p>
          <div className="row wrap">
            {found.times.map((t) => (
              <ActionButton
                key={t}
                label={t}
                run={() => call('updateFieldJob', { id: v.id, patch: { atTime: t } })}
                done={() => {
                  setFound(null);
                  done();
                }}
              />
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

const WIDTH = 360;
const HEIGHT = 260;

/** The visits as numbered places with lines between, and no outside map. */
function Route({ visits }: { visits: Visit[] }) {
  const { points } = layOut(
    visits.flatMap((v) => v.place ?? []),
    null,
    WIDTH,
    HEIGHT,
  );
  return (
    <svg
      className="customer-map"
      viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
      role="img"
      aria-label={`The way along ${String(visits.length)} visits, north at the top`}
    >
      <polyline
        className="ring"
        points={points.map((p) => `${String(p.x)},${String(p.y)}`).join(' ')}
      />
      {points.map((p, i) => (
        <g key={visits[i]?.id}>
          <circle className="dot" cx={p.x} cy={p.y} r={5}>
            <title>{visits[i]?.title}</title>
          </circle>
          <text x={p.x + 7} y={p.y + 3}>
            {i + 1}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function VisitPage({ id, can }: { id: string; can: Can }) {
  const team = useTeam();
  const data = useLoad<Visit>('fieldJob', { id });
  const [editing, setEditing] = useState(false);
  const [following, setFollowing] = useState(false);
  const fields = useFields(team);
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="visit" />;
  const v = data.data;
  const planned = v.status === 'planned';
  return (
    <>
      <Header title={v.title}>
        <StatusBadge visit={v} />
        {v.status !== 'done' && can('updateFieldJob') ? (
          <>
            <button
              type="button"
              onClick={() => {
                setEditing(!editing);
              }}
            >
              Edit
            </button>
            {planned && v.seriesId !== null ? (
              <ActionButton
                label="Cancel this and later ones"
                confirm="Cancel this visit and all later ones that repeat with it?"
                run={() =>
                  call('updateFieldJob', { id, patch: { status: 'cancelled' }, following: true })
                }
                done={data.reload}
              />
            ) : null}
            <ActionButton
              label={planned ? 'Cancel this visit' : 'Plan it again'}
              run={() =>
                call('updateFieldJob', { id, patch: { status: planned ? 'cancelled' : 'planned' } })
              }
              done={data.reload}
            />
          </>
        ) : null}
        {can('deleteFieldJob') ? (
          <ActionButton
            label="Delete"
            confirm="Delete this visit? Its photos stay with the customer."
            run={() => call('deleteFieldJob', { id })}
            done={() => {
              go('/visits');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/visits">← All visits</a>
      </p>
      {editing && v.status !== 'done' ? (
        <Card title="Edit visit">
          <SpecForm
            specs={fields}
            initial={{
              title: v.title,
              day: v.day,
              atTime: v.atTime ?? '',
              minutes: String(v.minutes),
              userId: v.userId ?? '',
              contactId: v.contactId ?? '',
              companyId: v.companyId ?? '',
              address: v.address ?? '',
              details: v.details ?? '',
              tellCustomer: v.tellCustomer,
            }}
            submit="Save visit"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (patch) => {
              const cleared = {
                atTime: null,
                userId: null,
                contactId: null,
                companyId: null,
                address: null,
                details: null,
              };
              await call('updateFieldJob', { id, patch: { ...cleared, ...patch }, following });
              setEditing(false);
              data.reload();
            }}
          >
            {v.seriesId === null ? null : (
              <label className="check wide">
                <input
                  type="checkbox"
                  checked={following}
                  onChange={(e) => {
                    setFollowing(e.target.checked);
                  }}
                />
                Change the later visits that repeat with it too
              </label>
            )}
          </SpecForm>
        </Card>
      ) : (
        <Card title="Details">
          <dl className="details">
            <dt>When</dt>
            <dd>
              {day(v.day)}
              {v.atTime === null ? '' : ` at ${v.atTime}`}, {v.minutes} minutes
            </dd>
            <dt>Who goes</dt>
            <dd>{v.userName ?? 'Nobody yet'}</dd>
            <dt>Customer</dt>
            <dd>
              {v.contactId === null ? null : (
                <a href={`#/contacts/${v.contactId}`}>{v.contactName ?? 'No name'}</a>
              )}{' '}
              {v.companyId === null ? null : (
                <a href={`#/companies/${v.companyId}`}>{v.companyName}</a>
              )}
              {v.contactId === null && v.companyId === null ? '—' : null}
            </dd>
            {v.contactPhone === null ? null : (
              <>
                <dt>Phone</dt>
                <dd>
                  <a href={`tel:${v.contactPhone}`}>{v.contactPhone}</a>
                </dd>
              </>
            )}
            <dt>Address</dt>
            <dd>{v.address ?? '—'}</dd>
            {v.ticketId === null ? null : (
              <>
                <dt>Ticket</dt>
                <dd>
                  <a href={`#/tickets/${v.ticketId}`}>Open the ticket</a>
                </dd>
              </>
            )}
          </dl>
          {v.seriesId === null ? null : <p className="muted">This visit repeats.</p>}
          {!v.tellCustomer || v.status !== 'planned' ? null : v.tellError === null ? (
            <p className="muted">
              The customer gets a message when it is planned and the day before.
            </p>
          ) : (
            <p role="alert">The customer was not told: {v.tellError}</p>
          )}
          {v.details === null ? null : <p className="pre">{v.details}</p>}
        </Card>
      )}
      {can('updateFieldJob') && v.status === 'planned' && v.userId !== null ? (
        <FindTime visit={v} done={data.reload} />
      ) : null}
      <OnMyWay visit={v} can={can} done={data.reload} />
      <VisitChecks visit={v} can={can} done={data.reload} />
      <Card title={`Photos (${String(v.photos.length)})`}>
        {can('addJobPhoto') && v.signedAt === null ? (
          <label className="row">
            <span>Add a photo (up to 10 MB)</span>
            <input
              type="file"
              accept="image/*"
              disabled={action.busy}
              onChange={(e) => {
                const input = e.currentTarget;
                const chosen = input.files?.[0];
                if (chosen === undefined) return;
                void action
                  .run(async () => {
                    if (chosen.size > 10 * 1024 * 1024) {
                      throw new Error('The photo is larger than 10 MB. Add a smaller one.');
                    }
                    await call('addJobPhoto', {
                      id,
                      name: chosen.name,
                      data: await base64(chosen),
                    });
                  })
                  .then(() => {
                    input.value = '';
                    data.reload();
                  });
              }}
            />
          </label>
        ) : null}
        <ErrorNote error={action.error} />
        <div className="row">
          {v.photos.map((p) => (
            <Photo key={p.fileId} photo={p} />
          ))}
        </div>
      </Card>
      {v.status === 'done' ? (
        <Card title="What was done">
          <p className="pre">{v.workDone}</p>
          {v.signedAt === null ? (
            <p className="muted">Not signed by the customer.</p>
          ) : (
            <>
              {v.signedDrawing === null ? null : <Drawn drawing={v.signedDrawing} />}
              <p>
                Signed by <strong>{v.signedName}</strong> on {day(v.signedAt)}
              </p>
            </>
          )}
          {can('reopenFieldJob') ? (
            <ActionButton
              label="Open it again"
              {...(v.signedAt === null
                ? {}
                : { confirm: 'Open it again? The customer’s signature is removed.' })}
              run={() => call('reopenFieldJob', { id })}
              done={data.reload}
            />
          ) : null}
        </Card>
      ) : planned && can('finishFieldJob') ? (
        <Finish visit={v} done={data.reload} />
      ) : null}
      {can('jobHelper') && v.status !== 'cancelled' ? (
        <HelperCard key={v.status} id={id} planned={planned} can={can} />
      ) : null}
      <BranchPick kind="visit" id={id} can={can} />
      <VisitCost key={`cost ${v.invoiceId ?? ''}`} visit={v} can={can} done={data.reload} />
    </>
  );
}

function Photo({ photo }: { photo: { fileId: string; name: string } }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const action = useAction();
  if (src !== null && !failed) {
    return (
      <img
        className="visit-photo"
        src={src}
        alt={photo.name}
        onError={() => {
          setFailed(true);
        }}
      />
    );
  }
  return (
    <span>
      {failed ? (
        <span className="muted">
          {photo.name}: this browser can not show this kind of photo. It is with the
          customer&rsquo;s files.
        </span>
      ) : (
        <button
          type="button"
          disabled={action.busy}
          onClick={() => {
            void action.run(async () => {
              const type = photo.name.split('.').at(-1)?.toLowerCase().replace('jpg', 'jpeg');
              const data = await base64(await fileFrom('downloadFile', { id: photo.fileId }));
              setSrc(`data:image/${type ?? 'jpeg'};base64,${data}`);
            });
          }}
        >
          Show {photo.name}
        </button>
      )}
      <ErrorNote error={action.error} />
    </span>
  );
}

/** What the customer signs: the work in words, their name, and a drawing if they like. */
function Finish({ visit, done }: { visit: Visit; done: () => void }) {
  const [work, setWork] = useState(visit.workDone ?? '');
  const [name, setName] = useState('');
  const [drawing, setDrawing] = useState('');
  const action = useAction();
  return (
    <Card title="Finish the visit">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action
            .run(() =>
              call('finishFieldJob', {
                id: visit.id,
                finish: {
                  workDone: work,
                  signedName: name.trim() === '' ? null : name,
                  signedDrawing: drawing === '' ? null : drawing,
                },
              }),
            )
            .then((ok) => {
              if (ok) done();
            });
        }}
      >
        <Field label="What was done">
          <textarea
            rows={4}
            value={work}
            onChange={(e) => {
              setWork(e.target.value);
            }}
          />
        </Field>
        <Field label="Name of the customer who signs (empty: nobody was there)">
          <input
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>
        {name.trim() === '' ? null : <SignPad value={drawing} onChange={setDrawing} />}
        <button type="submit" className="primary" disabled={work.trim() === '' || action.busy}>
          {name.trim() === '' ? 'Finish without a signature' : 'Sign and finish'}
        </button>
        <ErrorNote error={action.error} />
      </form>
    </Card>
  );
}

const lines = (drawing: string) =>
  drawing === ''
    ? []
    : drawing.split(';').map((s) => {
        const points = s.split(' ');
        // One dot is a line to itself, or it would not show.
        return (points.length === 1 ? [...points, ...points] : points).join(' ');
      });

function Drawn({ drawing }: { drawing: string }) {
  return (
    <svg className="sign-pad" viewBox="0 0 600 200" role="img" aria-label="The signature">
      {lines(drawing).map((l, i) => (
        <polyline key={i} points={l} />
      ))}
    </svg>
  );
}

/** A sheet of 600 by 200 to sign on with a finger or mouse; the typed name is always enough. */
function SignPad({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const drawing = useRef(false);
  const at = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const on = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));
    return `${String(on(((e.clientX - r.left) * 600) / r.width, 599))},${String(
      on(((e.clientY - r.top) * 200) / r.height, 199),
    )}`;
  };
  const stop = () => {
    drawing.current = false;
  };
  return (
    <div>
      <p className="muted">Sign here with a finger or the mouse, if you like.</p>
      <svg
        className="sign-pad"
        viewBox="0 0 600 200"
        role="img"
        aria-label="Sheet to sign on"
        onPointerDown={(e) => {
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drawing.current = true;
          if (value.length < 19_000) onChange(value === '' ? at(e) : `${value};${at(e)}`);
        }}
        onPointerMove={(e) => {
          const p = at(e);
          if (drawing.current && value.length < 19_000 && !value.endsWith(p)) {
            onChange(`${value} ${p}`);
          }
        }}
        onPointerUp={stop}
        onPointerCancel={stop}
      >
        {lines(value).map((l, i) => (
          <polyline key={i} points={l} />
        ))}
      </svg>
      {value === '' ? null : (
        <button
          type="button"
          onClick={() => {
            onChange('');
          }}
        >
          Clear the drawing
        </button>
      )}
    </div>
  );
}

/** On a ticket: the visits for it, and planning one. */
export function VisitsCard({ ticket, can }: { ticket: Ticket; can: Can }) {
  const team = useTeam();
  const list = useLoad<{ jobs: Visit[] }>(can('fieldJobs') ? 'fieldJobs' : null, {
    ticketId: ticket.id,
  });
  const [adding, setAdding] = useState(false);
  const jobs = list.data?.jobs ?? [];
  if (list.data === null) return <ErrorNote error={list.error} />;
  if (jobs.length === 0 && !can('createFieldJob')) return null;
  return (
    <Card title="Visits">
      <ul className="plain">
        {jobs.map((j) => (
          <li key={j.id} className="row">
            <a href={`#/visits/${j.id}`}>{j.title}</a>
            <span className="muted">
              {day(j.day)}
              {j.atTime === null ? '' : ` at ${j.atTime}`}, {j.userName ?? 'nobody yet'}
            </span>
            <StatusBadge visit={j} />
          </li>
        ))}
      </ul>
      {!can('createFieldJob') ? null : adding ? (
        <PlanForTicket
          ticket={ticket}
          team={team}
          cancel={() => {
            setAdding(false);
          }}
          saved={() => {
            setAdding(false);
            list.reload();
          }}
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Plan a visit to them
        </button>
      )}
    </Card>
  );
}

function PlanForTicket({
  ticket,
  team,
  cancel,
  saved,
}: {
  ticket: Ticket;
  team: Team;
  cancel: () => void;
  saved: () => void;
}) {
  const [userId, setUserId] = useState(team.meId);
  return (
    <SpecForm
      specs={[
        { key: 'title', label: 'What needs doing', required: true },
        { key: 'day', label: 'Day of the visit', type: 'date', required: true },
        { key: 'atTime', label: 'Agreed time (empty: any)', placeholder: '09:30' },
      ]}
      initial={{ title: ticket.subject.slice(0, 200), day: today() }}
      submit="Save visit"
      onCancel={cancel}
      onSubmit={async (job) => {
        await call('createFieldJob', { job: { ...job, userId, ticketId: ticket.id } });
        saved();
      }}
    >
      <OwnerSelect
        team={team}
        label="Who goes"
        nobody="Nobody yet"
        value={userId}
        onChange={setUserId}
      />
    </SpecForm>
  );
}

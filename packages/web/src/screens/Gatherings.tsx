import { useState } from 'react';
import { boxTime, call, when } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, go, useLoad } from '../ui.js';
import { ContactPicker, MarketingTabs } from './Marketing.js';
import { OnlinePayCard } from './OnlinePay.js';

type Can = (op: string) => boolean;
type GuestStatus = 'invited' | 'coming' | 'waiting' | 'came' | 'missed';

interface Gathering {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string | null;
  place: string | null;
  onlineUrl: string | null;
  places: number | null;
  details: string | null;
  formId: string | null;
  cancelledAt: string | null;
  counts: Record<GuestStatus, number>;
}
interface Guest {
  contactId: string;
  name: string;
  email: string | null;
  status: GuestStatus;
}

const STATUS: Record<GuestStatus, [string, string]> = {
  invited: ['invited', 'plain'],
  coming: ['coming', 'good'],
  waiting: ['waiting list', 'warn'],
  came: ['came', 'good'],
  missed: ["didn't come", 'bad'],
};

const taken = (g: Gathering) => g.counts.coming + g.counts.came + g.counts.missed;
const placesText = (g: Gathering) =>
  `${String(taken(g))}${g.places === null ? '' : ` of ${String(g.places)} places`}${
    g.counts.waiting > 0 ? `, ${String(g.counts.waiting)} waiting` : ''
  }`;

function GatheringForm({
  initial,
  onSave,
  onCancel,
}: {
  initial?: Gathering;
  onSave: (g: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const forms = useLoad<{ id: string; name: string }[]>('forms');
  const specs: FieldSpec[] = [
    { key: 'name', label: 'Event name', required: true },
    { key: 'startsAt', label: 'Starts', type: 'datetime', required: true },
    { key: 'endsAt', label: 'Ends (optional)', type: 'datetime' },
    { key: 'place', label: 'Where (optional)' },
    { key: 'onlineUrl', label: 'Online link (optional)', type: 'url' },
    { key: 'places', label: 'Number of places (empty for no limit)', type: 'number' },
    {
      key: 'formId',
      label: 'Sign-up form (optional)',
      type: 'select',
      options: (forms.data ?? []).map((f) => ({ value: f.id, label: f.name })),
    },
    { key: 'details', label: 'Details (optional)', type: 'textarea' },
  ];
  return (
    <SpecForm
      specs={specs}
      submit="Save event"
      onCancel={onCancel}
      {...(initial === undefined
        ? {}
        : {
            initial: {
              name: initial.name,
              startsAt: boxTime(initial.startsAt),
              endsAt: boxTime(initial.endsAt),
              place: initial.place ?? '',
              onlineUrl: initial.onlineUrl ?? '',
              places: initial.places === null ? '' : String(initial.places),
              formId: initial.formId ?? '',
              details: initial.details ?? '',
            },
          })}
      // Emptied boxes are sent as "nothing", so they can be cleared.
      onSubmit={(v) => onSave({ ...Object.fromEntries(specs.map((s) => [s.key, null])), ...v })}
    />
  );
}

export function Gatherings({ can }: { can: Can }) {
  const list = useLoad<Gathering[]>('gatherings');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Events">
        {can('createGathering') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New event
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="gatherings" can={can} />
      {adding ? (
        <Card title="New event">
          <GatheringForm
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (gathering) => {
              const g = await call<Gathering>('createGathering', { gathering });
              go(`/gatherings/${g.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="events" />
      ) : list.data.length === 0 ? (
        <Empty>No events yet. Plan an open day, a class or a webinar and let people sign up.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Event</th>
              <th>Starts</th>
              <th>Where</th>
              <th>Signed up</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((g) => (
              <tr key={g.id}>
                <td>
                  <a href={`#/gatherings/${g.id}`}>{g.name}</a>{' '}
                  {g.cancelledAt === null ? null : <Badge tone="bad">cancelled</Badge>}
                </td>
                <td>{when(g.startsAt)}</td>
                <td>{g.place ?? (g.onlineUrl === null ? '' : 'Online')}</td>
                <td>{placesText(g)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function GatheringPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ gathering: Gathering; guests: Guest[] }>('gathering', { id });
  const [editing, setEditing] = useState(false);
  const [contactId, setContactId] = useState('');
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="event" />;
  const { gathering: g, guests } = data.data;
  const added = () => {
    setContactId('');
    data.reload();
  };
  return (
    <>
      <Header title={g.name}>
        {g.cancelledAt === null ? null : <Badge tone="bad">cancelled</Badge>}
        {can('updateGathering') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('cancelGathering') && g.cancelledAt === null ? (
          <ActionButton
            label="Cancel event"
            confirm={`Cancel "${g.name}"? SAM notes it for everyone coming or waiting, but sends no message by itself.`}
            run={() => call('cancelGathering', { id })}
            done={data.reload}
          />
        ) : null}
        {can('deleteGathering') ? (
          <ActionButton
            label="Delete event"
            confirm={`Delete "${g.name}" and its guest list?`}
            run={() => call('deleteGathering', { id })}
            done={() => {
              go('/gatherings');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/gatherings">← All events</a>
      </p>
      <Card title={editing ? 'Edit event' : 'About'}>
        {editing ? (
          <GatheringForm
            initial={g}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await call('updateGathering', { id, patch });
              setEditing(false);
              data.reload();
            }}
          />
        ) : (
          <>
            <p>
              {when(g.startsAt)}
              {g.endsAt === null ? '' : ` to ${when(g.endsAt)}`}
              {g.place === null ? '' : ` · ${g.place}`}
            </p>
            {g.onlineUrl === null ? null : (
              <p>
                <a href={g.onlineUrl} target="_blank" rel="noreferrer">
                  {g.onlineUrl}
                </a>
              </p>
            )}
            {g.details === null ? null : <p className="pre">{g.details}</p>}
            {g.formId === null ? (
              <p className="muted">
                Choose a sign-up form under Edit, and everyone who answers it is signed up.
              </p>
            ) : (
              <p>
                People sign up with <a href={`#/forms/${g.formId}`}>this form</a>.
              </p>
            )}
            <p className="muted small">
              Automations can start with event.signed_up, event.starting_soon (a day before),
              event.attended or event.missed to send reminders and follow-ups.
            </p>
          </>
        )}
      </Card>
      {can('onlinePay') && g.cancelledAt === null ? (
        <OnlinePayCard target={{ gatheringId: g.id }} can={can} />
      ) : null}
      <Card title={`Guests: ${placesText(g)}`}>
        {can('takeZoomAttendance') &&
        g.onlineUrl?.includes('zoom.us/') === true &&
        new Date(g.startsAt) < new Date() ? (
          <ZoomAttendance id={g.id} done={data.reload} />
        ) : null}
        {can('signUpGuest') && g.cancelledAt === null ? (
          <div className="row">
            <ContactPicker label="Guest" value={contactId} onChange={setContactId} />
            {contactId === '' ? null : (
              <>
                <ActionButton
                  primary
                  label="Sign up"
                  run={() => call('signUpGuest', { id, contactId })}
                  done={added}
                />
                <ActionButton
                  label="Note as invited"
                  run={() => call('inviteGuests', { id, contactIds: [contactId] })}
                  done={added}
                />
              </>
            )}
          </div>
        ) : null}
        {guests.length === 0 ? (
          <Empty>Nobody yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Guest</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {guests.map((x) => {
                const args = { id, contactId: x.contactId };
                return (
                  <tr key={x.contactId}>
                    <td>
                      <a href={`#/contacts/${x.contactId}`}>{x.name}</a>
                    </td>
                    <td>
                      <Badge tone={STATUS[x.status][1]}>{STATUS[x.status][0]}</Badge>
                    </td>
                    <td className="row">
                      {can('markGuest') && x.status !== 'came' ? (
                        <ActionButton
                          label="Came"
                          run={() => call('markGuest', { ...args, status: 'came' })}
                          done={data.reload}
                        />
                      ) : null}
                      {can('markGuest') && x.status === 'coming' ? (
                        <ActionButton
                          label="Didn't come"
                          run={() => call('markGuest', { ...args, status: 'missed' })}
                          done={data.reload}
                        />
                      ) : null}
                      {can('removeGuest') ? (
                        <ActionButton
                          label="Remove"
                          confirm={`Take ${x.name} off the guest list?`}
                          run={() => call('removeGuest', args)}
                          done={data.reload}
                        />
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

/** Takes who came from Zoom's own report of the meeting. */
function ZoomAttendance({ id, done }: { id: string; done: () => void }) {
  const [found, setFound] = useState<{ came: number; unknown: string[] } | null>(null);
  return (
    <>
      <ActionButton
        label="Take who came from Zoom"
        run={async () => {
          setFound(await call('takeZoomAttendance', { id }));
        }}
        done={done}
      />
      {found === null ? null : (
        <p role="status">
          Marked as came: {found.came}.
          {found.unknown.length === 0
            ? ''
            : ` Zoom also saw these, but gave no email address of a guest, so mark them yourself: ${found.unknown.join(', ')}.`}
        </p>
      )}
    </>
  );
}

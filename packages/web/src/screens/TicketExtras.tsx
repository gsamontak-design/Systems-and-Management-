import { useEffect, useState } from 'react';
import { call, type Ticket } from '../api.js';
import { SpecForm } from '../kit.js';
import {
  Calculated,
  customInitial,
  customSpecs,
  recordPatch,
  type CustomField,
} from '../recordFields.js';
import { Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import type { TicketType } from './TicketViews.js';

type Can = (op: string) => boolean;

/** What kind of ticket it is, with the details that kind asks for. */
export function TicketDetails({
  ticket,
  can,
  saved,
}: {
  ticket: Ticket;
  can: Can;
  saved: () => void;
}) {
  const types = useLoad<TicketType[]>('ticketTypes');
  const data = useLoad<{
    typeId: string | null;
    custom: Record<string, unknown>;
    fields: (CustomField & { needed: boolean })[];
  }>('ticketFields', { id: ticket.id });
  const [done, setDone] = useState(false);
  const action = useAction();
  if (data.data === null || types.data === null) {
    return <ErrorNote error={data.error ?? types.error} />;
  }
  const { typeId, custom, fields } = data.data;
  if (types.data.length === 0 && fields.length === 0) return null;
  const specs = customSpecs(
    fields.map((f) => (f.needed ? { ...f, label: `${f.label} (needed to solve it)` } : f)),
  );
  return (
    <Card title="Your own fields">
      {types.data.length === 0 ? null : (
        <Field label="Kind of ticket">
          <select
            value={typeId ?? ''}
            disabled={!can('updateTicket') || action.busy}
            onChange={(e) => {
              setDone(false);
              void action
                .run(() =>
                  call('updateTicket', {
                    id: ticket.id,
                    patch: { typeId: e.target.value === '' ? null : e.target.value },
                  }),
                )
                .then(() => {
                  data.reload();
                  saved();
                });
            }}
          >
            <option value="">No kind</option>
            {types.data.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {fields.length === 0 ? null : (
        <fieldset className="filter-rules" disabled={!can('saveTicketFields')}>
          <SpecForm
            key={JSON.stringify([typeId, custom])}
            specs={specs}
            initial={customInitial(fields, custom)}
            submit="Save fields"
            onSubmit={async (v) => {
              await call('saveTicketFields', {
                id: ticket.id,
                custom: recordPatch(specs, v).custom ?? {},
              });
              setDone(true);
              data.reload();
              saved();
            }}
          >
            <Calculated fields={fields} custom={custom} />
          </SpecForm>
        </fieldset>
      )}
      <ErrorNote error={action.error} />
      {done ? <p role="status">Saved.</p> : null}
      <p className="muted small">Only your team sees these.</p>
    </Card>
  );
}

const LOOK_AGAIN_MS = 15_000;

/** Who else has this ticket open, and whether something came in since the page was loaded. */
export function OthersHere({
  ticketId,
  writing,
  last,
  reload,
}: {
  ticketId: string;
  writing: boolean;
  /** The last message on this screen. */
  last: string | null;
  reload: () => void;
}) {
  const [now, setNow] = useState<{
    others: { name: string; writing: boolean }[];
    latest: string | null;
  } | null>(null);
  useEffect(() => {
    let live = true;
    const ask = () => {
      // Only a hint: when it can't be asked, sending an answer still checks.
      call<NonNullable<typeof now>>('ticketPresence', { id: ticketId, writing })
        .then((r) => {
          if (live) setNow(r);
        })
        .catch(() => undefined);
    };
    ask();
    const timer = setInterval(ask, LOOK_AGAIN_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [ticketId, writing, last]);
  if (now === null) return null;
  const writer = now.others.filter((o) => o.writing).map((o) => o.name);
  const reader = now.others.filter((o) => !o.writing).map((o) => o.name);
  const are = (n: number) => (n === 1 ? 'is' : 'are');
  return (
    <div role="status">
      {writer.length === 0 ? null : (
        <p className="notice">
          {writer.join(' and ')} {are(writer.length)} writing an answer here right now.
        </p>
      )}
      {reader.length === 0 ? null : (
        <p className="muted">
          {reader.join(' and ')} {are(reader.length)} looking at this ticket too.
        </p>
      )}
      {now.latest === last ? null : (
        <p className="notice row">
          There is something new on this ticket.
          <button type="button" onClick={reload}>
            Show it
          </button>
        </p>
      )}
    </div>
  );
}

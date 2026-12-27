import { useState } from 'react';
import { call, money } from '../api.js';
import { ActionButton, CopyBox, SpecForm } from '../kit.js';
import { Badge, Card, ErrorNote, useLoad } from '../ui.js';

/** core's JobHelper. */
interface Helper {
  name: string;
  email: string | null;
  cents: number;
  status: 'asked' | 'accepted' | 'declined' | 'finished';
  note: string | null;
  billId: string | null;
  link: string | null;
}
const STATUS: Record<Helper['status'], [string, 'good' | 'plain' | 'bad']> = {
  asked: ['Asked, no answer yet', 'plain'],
  accepted: ['Will do it', 'good'],
  declined: ['Said no', 'bad'],
  finished: ['Finished it', 'good'],
};

/** Gives a visit to someone outside the business, who answers and finishes it on their own page. */
export function HelperCard({
  id,
  planned,
  can,
}: {
  id: string;
  planned: boolean;
  can: (op: string) => boolean;
}) {
  const loaded = useLoad<{ helper: Helper | null; relayCan: boolean; currency: string }>(
    'jobHelper',
    { id },
  );
  const suppliers = useLoad<{ id: string; name: string }[]>(can('suppliers') ? 'suppliers' : null);
  const [asking, setAsking] = useState(false);
  const [sent, setSent] = useState(false);
  if (loaded.error !== null) return <ErrorNote error={loaded.error} />;
  if (loaded.data === null) return null;
  const { helper: h, relayCan, currency } = loaded.data;
  const open = planned && can('askHelper');
  if (h === null && !open) return null;
  return (
    <Card title="A helper from outside">
      {h === null ? (
        <p className="muted">
          Can’t do it yourself? Give this visit to someone who works for you now and then. They get
          a page with only this job and what you pay them. They say yes or no there, send photos and
          tell you when it is done. SAM then writes down the bill to pay them.
        </p>
      ) : (
        <>
          <p>
            <strong>{h.name}</strong> for {money(h.cents, currency)}{' '}
            <Badge tone={STATUS[h.status][1]}>{STATUS[h.status][0]}</Badge>
          </p>
          {h.note === null ? null : <p className="pre">{h.note}</p>}
          {h.billId === null ? null : (
            <p>
              <a href="#/bills">Open your bills</a>
            </p>
          )}
          {open && (h.status === 'asked' || h.status === 'accepted') ? (
            <>
              {h.link === null ? null : <CopyBox label="Their link" value={h.link} />}
              {sent ? <p className="good">The email is on its way.</p> : null}
              <div className="row">
                {h.email !== null && can('emailHelper') ? (
                  <ActionButton
                    label={`Email it to ${h.email}`}
                    run={() => call('emailHelper', { id })}
                    done={() => {
                      setSent(true);
                    }}
                  />
                ) : null}
                <ActionButton
                  label="Take them off"
                  confirm={`Take ${h.name} off this visit? Their link stops working.`}
                  run={() => call('takeHelperOff', { id })}
                  done={loaded.reload}
                />
              </div>
            </>
          ) : null}
        </>
      )}
      {!open || (h !== null && h.status !== 'declined') ? null : !relayCan ? (
        <p className="muted">
          This needs your website relay, in its newest version. See{' '}
          <a href="#/settings">Settings</a>.
        </p>
      ) : !asking ? (
        <button
          type="button"
          onClick={() => {
            setAsking(true);
          }}
        >
          {h === null ? 'Ask a helper' : 'Ask someone else'}
        </button>
      ) : suppliers.data?.length === 0 ? (
        <p>
          Add them under <a href="#/suppliers">Suppliers</a> first, with their email address.
        </p>
      ) : (
        <SpecForm
          specs={[
            {
              key: 'supplierId',
              label: 'Who',
              type: 'select',
              required: true,
              options: [
                { value: '', label: 'Choose' },
                ...(suppliers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
              ],
            },
            { key: 'amount', label: 'What you pay them', type: 'number', required: true },
          ]}
          submit="Make their page"
          onCancel={() => {
            setAsking(false);
          }}
          onSubmit={async (v) => {
            await call('askHelper', { id, ...v });
            setAsking(false);
            loaded.reload();
          }}
        />
      )}
    </Card>
  );
}

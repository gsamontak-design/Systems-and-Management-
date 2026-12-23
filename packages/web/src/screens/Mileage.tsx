import { call, day, type Expense, type Project } from '../api.js';
import { SpecForm } from '../kit.js';
import { Card, ErrorNote, useLoad } from '../ui.js';
import { useCustomerFields } from './Equipment.js';

type Can = (op: string) => boolean;

/** core's MileageRate. */
interface Rate {
  unit: 'mile' | 'km';
  rate: number;
  checkedAt: string | null;
  checkedOn: string | null;
}

const plural = (n: number, unit: 'mile' | 'km') =>
  `${String(n)} ${unit === 'mile' && n !== 1 ? 'miles' : unit}`;

/** A journey as an expense, at the rate the business set itself. */
export function MileageCard({
  can,
  cancel,
  saved,
}: {
  can: Can;
  cancel: () => void;
  saved: () => void;
}) {
  const rate = useLoad<{ rate: Rate | null }>('mileageRate');
  const projects = useLoad<Project[]>('projects');
  const company = useCustomerFields().filter((f) => f.key === 'companyId');
  if (rate.data === null) return <ErrorNote error={rate.error} />;
  const r = rate.data.rate;
  return (
    <Card title="Claim a journey">
      <ErrorNote error={projects.error} />
      {r === null ? (
        <p>
          Set what you pay for each mile or km first
          {can('saveMileageRate') ? '.' : ': ask the owner.'}
        </p>
      ) : (
        <>
          <SpecForm
            specs={[
              { key: 'from', label: 'From', required: true },
              { key: 'to', label: 'To', required: true },
              {
                key: 'distance',
                label: `How many ${r.unit === 'mile' ? 'miles' : 'km'}, there and back`,
                type: 'number',
                required: true,
              },
              { key: 'spentOn', label: 'Driven on (empty: today)', type: 'date' },
              {
                key: 'projectId',
                label: 'Project',
                type: 'select',
                options: (projects.data ?? []).map((p) => ({ value: p.id, label: p.name })),
              },
              ...company,
              { key: 'note', label: 'Why', wide: true },
              { key: 'billable', label: 'The customer pays this back', type: 'checkbox' },
            ]}
            submit="Save journey"
            onCancel={cancel}
            onSubmit={async (journey) => {
              await call<Expense>('claimMileage', { journey });
              saved();
            }}
          />
          <p className="muted">
            Your own rate: {r.rate} for each {r.unit}.{' '}
            {r.checkedOn === null
              ? 'Nobody noted where it was checked. SAM does not know the official rates.'
              : `Checked on ${day(r.checkedOn)}: ${r.checkedAt ?? ''}.`}
          </p>
        </>
      )}
      {can('saveMileageRate') ? (
        <details open={r === null}>
          <summary>What you pay for each mile or km</summary>
          <SpecForm
            key={JSON.stringify(r)}
            specs={[
              {
                key: 'unit',
                label: 'For each',
                type: 'select',
                required: true,
                options: [
                  { value: 'mile', label: 'mile' },
                  { value: 'km', label: 'km' },
                ],
              },
              {
                key: 'rate',
                label: 'You pay (in your own currency)',
                type: 'number',
                required: true,
              },
              { key: 'checkedAt', label: 'Where you checked it (optional)' },
              { key: 'checkedOn', label: 'Checked on', type: 'date' },
            ]}
            initial={{
              unit: r?.unit ?? 'mile',
              rate: r === null ? '' : String(r.rate),
              checkedAt: r?.checkedAt ?? '',
              checkedOn: r?.checkedOn ?? '',
            }}
            submit="Save rate"
            onSubmit={async (v) => {
              await call('saveMileageRate', { rate: v });
              rate.reload();
            }}
          >
            <p className="muted small wide">
              This is your own choice, not an official rate. Tax offices set their own and change
              them: check yours. Earlier claims keep the rate they were made with.
            </p>
          </SpecForm>
        </details>
      ) : null}
    </Card>
  );
}

/** Under an expense that is a journey. */
export function JourneyNote({ expense: x }: { expense: Expense }) {
  const m = x.mileage;
  if (m == null) return null;
  return (
    <div className="muted small">
      {m.from} to {m.to}, {plural(m.distance, m.unit)} at {m.rate} {x.currency} each
      {m.by === null ? '' : ` · ${m.by}`}
    </div>
  );
}

/** Puts a claim's distance right; the amount follows. */
export function DistanceForm({
  expense: x,
  cancel,
  saved,
}: {
  expense: Expense;
  cancel: () => void;
  saved: () => void;
}) {
  return (
    <SpecForm
      specs={[
        {
          key: 'distance',
          label: `Distance in ${x.mileage?.unit === 'km' ? 'km' : 'miles'}`,
          type: 'number',
          required: true,
        },
      ]}
      initial={{ distance: String(x.mileage?.distance ?? '') }}
      submit="Save distance"
      onCancel={cancel}
      onSubmit={async (v) => {
        await call('correctMileage', { id: x.id, distance: v.distance });
        saved();
      }}
    />
  );
}

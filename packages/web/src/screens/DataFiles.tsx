import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { FolderPicker } from './FolderPicker.js';

interface Settings {
  folder: string;
  kinds: string[];
  mode: 'whole' | 'changes';
  every: 'hour' | 'day' | 'week' | 'month';
  weekday: number;
  dayOfMonth: number;
  at: string;
  lastGoodAt: string | null;
  lastError: string | null;
  lastWrote: string | null;
  nextAt: string;
  schedule: string;
  into: string;
}
interface Status {
  kinds: { key: string; label: string }[];
  settings: Settings | null;
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Records as CSV files in a folder, on a schedule. Off until the owner turns it on. */
export function DataFilesCard() {
  const r = useLoad<Status>('dataExport');
  const [editing, setEditing] = useState(false);
  const s = r.data?.settings ?? null;
  return (
    <Card title="Data as files for other programs">
      <p className="muted">
        SAM can write your records as CSV files into a folder, again and again, for a report program
        or a data warehouse. Snowflake, BigQuery and many other programs can load files like these;
        how they collect them is set up over there.
      </p>
      <p>
        <strong>These files are not encrypted.</strong> Everyone who can open the folder can read
        them, and so can the company that keeps it in sync, if there is one. If you erase someone in
        SAM, delete the older files yourself.
      </p>
      <ErrorNote error={r.error} />
      {r.data === null ? (
        <Loading what="the settings" />
      ) : s === null || editing ? (
        <ExportForm
          kinds={r.data.kinds}
          settings={s}
          cancel={
            s === null
              ? undefined
              : () => {
                  setEditing(false);
                }
          }
          saved={() => {
            setEditing(false);
            r.reload();
          }}
        />
      ) : (
        <>
          <p role="status">
            <Badge tone={s.lastError === null ? 'good' : 'bad'}>
              {s.lastError === null ? 'on' : 'there is a problem'}
            </Badge>{' '}
            {s.schedule}, into {s.into}.{' '}
            {s.lastGoodAt === null
              ? 'Nothing written yet.'
              : `Last written ${when(s.lastGoodAt)}: ${s.lastWrote ?? ''}.`}{' '}
            Next: {when(s.nextAt)}, while SAM is running.
          </p>
          {s.lastError === null ? null : <ErrorNote error={`Last try: ${s.lastError}`} />}
          <div className="row">
            <ActionButton
              label="Write the files now"
              primary
              run={() => call('exportDataNow')}
              done={r.reload}
            />
            <button
              type="button"
              onClick={() => {
                setEditing(true);
              }}
            >
              Change the export
            </button>
            <ActionButton
              label="Turn the export off"
              confirm="Stop writing files? The ones already in the folder stay there until you delete them."
              run={() => call('saveDataExport', { export: null })}
              done={r.reload}
            />
          </div>
        </>
      )}
    </Card>
  );
}

function ExportForm({
  kinds,
  settings: s,
  cancel,
  saved,
}: {
  kinds: Status['kinds'];
  settings: Settings | null;
  cancel: (() => void) | undefined;
  saved: () => void;
}) {
  const [v, setV] = useState({
    folder: s?.folder ?? '',
    kinds: s?.kinds ?? [],
    mode: s?.mode ?? 'whole',
    every: s?.every ?? 'day',
    weekday: s?.weekday ?? 1,
    dayOfMonth: s?.dayOfMonth ?? 1,
    at: s?.at ?? '06:00',
  });
  const { busy, error, run } = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => call('saveDataExport', { export: v })).then((ok) => {
          if (ok) saved();
        });
      }}
    >
      <fieldset className="plain-set">
        <legend>What to write</legend>
        {kinds.map((k) => (
          <label key={k.key} className="check">
            <input
              type="checkbox"
              checked={v.kinds.includes(k.key)}
              onChange={(e) => {
                setV({
                  ...v,
                  kinds: e.target.checked
                    ? [...v.kinds, k.key]
                    : v.kinds.filter((x) => x !== k.key),
                });
              }}
            />
            {k.label}
          </label>
        ))}
      </fieldset>
      <FolderPicker
        label="Where the files go"
        value={v.folder}
        onChange={(folder) => {
          setV({ ...v, folder });
        }}
      />
      <Field label="How much each time">
        <select
          value={v.mode}
          onChange={(e) => {
            setV({ ...v, mode: e.target.value === 'changes' ? 'changes' : 'whole' });
          }}
        >
          <option value="whole">Everything, over the files of last time</option>
          <option value="changes">Only what changed, in new files, with a list of deletions</option>
        </select>
      </Field>
      <Field label="How often to write">
        <select
          value={v.every}
          onChange={(e) => {
            setV({ ...v, every: e.target.value as Settings['every'] });
          }}
        >
          <option value="hour">Every hour</option>
          <option value="day">Every day</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
        </select>
      </Field>
      {v.every === 'week' ? (
        <Field label="On which day">
          <select
            value={v.weekday}
            onChange={(e) => {
              setV({ ...v, weekday: Number(e.target.value) });
            }}
          >
            {DAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {v.every === 'month' ? (
        <Field label="On which day of the month">
          <input
            type="number"
            min={1}
            max={28}
            required
            value={v.dayOfMonth}
            onChange={(e) => {
              setV({ ...v, dayOfMonth: Number(e.target.value) });
            }}
          />
        </Field>
      ) : null}
      {v.every === 'hour' ? null : (
        <Field label="At">
          <input
            type="time"
            required
            value={v.at}
            onChange={(e) => {
              setV({ ...v, at: e.target.value });
            }}
          />
        </Field>
      )}
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="submit"
          className="primary"
          disabled={busy || v.kinds.length === 0 || v.folder === ''}
        >
          {s === null ? 'Turn the export on' : 'Save the export'}
        </button>
        {cancel === undefined ? null : (
          <button type="button" onClick={cancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

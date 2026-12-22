import { useState } from 'react';
import { call, day } from '../api.js';
import { bulkText, type BulkResult, type LabelledType } from '../care.js';
import { OwnerSelect, useTeam } from '../owners.js';
import { Card, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';
import { ContactTabs } from './ContactTools.js';
import { KeepCurrentCard, SuggestedFixes } from './Suggestions.js';

interface Quality {
  type: LabelledType;
  total: number;
  score: number | null;
  complete: number | null;
  fresh: number | null;
  issues: { id: string; label: string; records: number }[];
}
interface Wrong {
  field: string;
  reason: string;
  value: string;
  suggestion: string | null;
}
interface QualityRecord {
  id: string;
  name: string;
  ownerName: string | null;
  touchedAt: string;
  wrong: Wrong[];
}

const KINDS: Record<LabelledType, { title: string; path: string; update: string }> = {
  contact: { title: 'Contacts', path: 'contacts', update: 'updateContact' },
  company: { title: 'Companies', path: 'companies', update: 'updateCompany' },
  deal: { title: 'Open deals', path: 'deals', update: 'updateDeal' },
};

/** Details that can be typed in right here; the others are set on the record itself. */
const FILL: Record<string, { field: string; label: string; type: string }> = {
  'missing:email': { field: 'email', label: 'Email', type: 'email' },
  'missing:phone': { field: 'phone', label: 'Phone', type: 'tel' },
  'missing:domain': { field: 'domain', label: 'Website', type: 'text' },
  'missing:industry': { field: 'industry', label: 'Industry', type: 'text' },
  'missing:amountCents': { field: 'amount', label: 'Amount', type: 'number' },
  'missing:closeDate': { field: 'closeDate', label: 'Close date', type: 'date' },
};

/** How complete and fresh the records are, and the ones to put right. */
export function DataQuality({ can }: { can: (op: string) => boolean }) {
  const [days, setDays] = useState(180);
  const [open, setOpen] = useState<{ type: LabelledType; issue: string; label: string } | null>(
    null,
  );
  const quality = useLoad<Quality[]>('dataQuality', { days });
  return (
    <>
      <Header title="Data quality">
        <select
          aria-label="Old means not touched for"
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
          }}
        >
          <option value={30}>Old after 1 month</option>
          <option value={90}>Old after 3 months</option>
          <option value={180}>Old after 6 months</option>
          <option value={365}>Old after 1 year</option>
          <option value={730}>Old after 2 years</option>
        </select>
      </Header>
      <ContactTabs current="quality" can={can} />
      <p className="muted">
        The score is the average of two things: how many of the useful details are filled in, and
        how many records were touched lately. Pick a line to see the records and put them right.
      </p>
      <ErrorNote error={quality.error} />
      {quality.data === null ? (
        quality.error === null ? (
          <Loading what="data quality" />
        ) : null
      ) : (
        <div className="grid3">
          {quality.data.map((q) => (
            <Card key={q.type} title={KINDS[q.type].title}>
              {q.score === null ? (
                <Empty>Nothing here yet.</Empty>
              ) : (
                <>
                  <p>
                    <strong className="quality-score">{q.score}</strong> out of 100
                  </p>
                  <Meter label="Filled in" value={q.complete ?? 0} />
                  <Meter label="Fresh" value={q.fresh ?? 0} />
                  <ul className="list">
                    {q.issues.map((i) => (
                      <li key={i.id} className="row between">
                        {i.records === 0 ? (
                          <span className="muted">{i.label}</span>
                        ) : (
                          <button
                            type="button"
                            className="link"
                            aria-label={`${i.label}: ${String(i.records)} ${KINDS[q.type].title.toLowerCase()}`}
                            aria-pressed={open?.type === q.type && open.issue === i.id}
                            onClick={() => {
                              setOpen({ type: q.type, issue: i.id, label: i.label });
                            }}
                          >
                            {i.label}
                          </button>
                        )}
                        <span>{i.records}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </Card>
          ))}
        </div>
      )}
      {open === null ? null : (
        <IssueRecords
          key={`${open.type} ${open.issue}`}
          {...open}
          days={days}
          can={can}
          changed={quality.reload}
        />
      )}
      {can('suggestions') ? <SuggestedFixes can={can} changed={quality.reload} /> : null}
      {can('keepCurrent') ? <KeepCurrentCard can={can} changed={quality.reload} /> : null}
    </>
  );
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <label className="quality-meter small">
      <span>{label}</span>
      <progress max={100} value={value} />
      <span>{value}%</span>
    </label>
  );
}

function IssueRecords({
  type,
  issue,
  label,
  days,
  can,
  changed,
}: {
  type: LabelledType;
  issue: string;
  label: string;
  days: number;
  can: (op: string) => boolean;
  changed: () => void;
}) {
  const [limit, setLimit] = useState(100);
  const list = useLoad<{ items: QualityRecord[]; total: number }>('dataQualityRecords', {
    type,
    issue,
    days,
    limit,
  });
  const team = useTeam();
  const [picked, setPicked] = useState<string[]>([]);
  // Undefined until someone is chosen: then it is the person signed in.
  const [chosen, setChosen] = useState<string | null>();
  const ownerId = chosen === undefined ? team.meId : chosen;
  const [result, setResult] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const kind = KINDS[type];
  const editable = can(kind.update);
  const reload = () => {
    list.reload();
    changed();
  };
  const fix = (id: string, patch: Record<string, unknown>) =>
    run(() => call(kind.update, { id, patch })).then((ok) => {
      if (ok) reload();
    });
  if (list.data === null) {
    return list.error === null ? <Loading what="records" /> : <ErrorNote error={list.error} />;
  }
  const { items, total } = list.data;
  const shown = picked.filter((id) => items.some((r) => r.id === id));
  return (
    <Card title={`${kind.title}: ${label.toLowerCase()} (${String(total)})`}>
      {editable && items.length > 0 ? (
        <div className="row add-row">
          <span>{shown.length} picked</span>
          <OwnerSelect team={team} value={ownerId} label="New owner" onChange={setChosen} />
          <button
            type="button"
            className="primary"
            disabled={busy || shown.length === 0}
            onClick={() => {
              void run(async () => {
                const r = await call<BulkResult>('assignOwner', { type, ids: shown, ownerId });
                setResult(bulkText(r));
                setPicked([]);
                reload();
              });
            }}
          >
            {ownerId === null ? 'Take the owner off' : 'Give them this owner'}
          </button>
        </div>
      ) : null}
      <ErrorNote error={error ?? list.error} />
      {result === null ? null : <p role="status">{result}</p>}
      {items.length === 0 ? (
        <Empty>All put right.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {editable ? (
                <th>
                  <input
                    type="checkbox"
                    aria-label="Pick all shown"
                    checked={shown.length === items.length}
                    onChange={(e) => {
                      setPicked(e.target.checked ? items.map((r) => r.id) : []);
                    }}
                  />
                </th>
              ) : null}
              <th>Name</th>
              <th>Owner</th>
              <th>Last touched</th>
              <th>{issue === 'wrong' ? 'What looks wrong' : 'Put it right'}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((r) => (
              <tr key={r.id}>
                {editable ? (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Pick ${r.name}`}
                      checked={shown.includes(r.id)}
                      onChange={(e) => {
                        setPicked(
                          e.target.checked ? [...shown, r.id] : shown.filter((id) => id !== r.id),
                        );
                      }}
                    />
                  </td>
                ) : null}
                <td>
                  <a href={`#/${kind.path}/${r.id}`}>{r.name}</a>
                </td>
                <td>{r.ownerName ?? '—'}</td>
                <td>{day(r.touchedAt)}</td>
                <td>
                  {issue === 'wrong' ? (
                    r.wrong.map((w) => (
                      <div key={w.field}>
                        <span>
                          {w.reason}: <strong>{w.value}</strong>
                        </span>
                        {editable ? (
                          <FixBox
                            name={r.name}
                            label="Right value"
                            type={w.field === 'closeDate' ? 'date' : 'text'}
                            start={w.suggestion ?? w.value}
                            busy={busy}
                            save={(value) => void fix(r.id, { [w.field]: value })}
                          />
                        ) : null}
                      </div>
                    ))
                  ) : FILL[issue] === undefined || !editable ? (
                    <a href={`#/${kind.path}/${r.id}`}>Open</a>
                  ) : (
                    <FixBox
                      name={r.name}
                      label={FILL[issue].label}
                      type={FILL[issue].type}
                      start=""
                      busy={busy}
                      save={(value) =>
                        void fix(r.id, {
                          [FILL[issue]?.field ?? '']:
                            FILL[issue]?.type === 'number' ? Number(value) : value,
                        })
                      }
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {items.length < total && limit < 1000 ? (
        <button
          type="button"
          onClick={() => {
            setLimit(1000);
          }}
        >
          Show more
        </button>
      ) : null}
    </Card>
  );
}

/** One value to type or accept, saved on the record. */
function FixBox({
  name,
  label,
  type,
  start,
  busy,
  save,
}: {
  name: string;
  label: string;
  type: string;
  start: string;
  busy: boolean;
  save: (value: string) => void;
}) {
  const [value, setValue] = useState(start);
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        save(value.trim());
      }}
    >
      <input
        aria-label={`${label} for ${name}`}
        type={type}
        {...(type === 'number' ? { min: 0, step: 'any' } : {})}
        required
        placeholder={label}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
        }}
      />
      <button type="submit" disabled={busy || value.trim() === ''}>
        Save
      </button>
    </form>
  );
}

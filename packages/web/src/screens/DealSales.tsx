import { useState } from 'react';
import { call, type Deal } from '../api.js';
import { SpecForm } from '../kit.js';
import { ownerName, useTeam } from '../owners.js';
import {
  Calculated,
  customInitial,
  customSpecs,
  recordPatch,
  type CustomField,
} from '../recordFields.js';
import { Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { saveRecord } from '../saveRecord.js';

type Can = (op: string) => boolean;

/** Edit a deal's own (custom) fields. Shows nothing when there are none. */
export function DealFields({ deal, done }: { deal: Deal; done: () => void }) {
  const fields = useLoad<CustomField[]>('customFields', { objectType: 'deal' });
  const [editing, setEditing] = useState(false);
  const specs = customSpecs(fields.data ?? []);
  if (specs.length === 0) return null;
  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => {
          setEditing(true);
        }}
      >
        Edit fields
      </button>
    );
  }
  return (
    <SpecForm
      specs={specs}
      initial={customInitial(fields.data ?? [], deal.custom)}
      submit="Save fields"
      onCancel={() => {
        setEditing(false);
      }}
      onSubmit={async (values) => {
        await saveRecord('updateDeal', deal.id, recordPatch(specs, values), deal);
        setEditing(false);
        done();
      }}
    >
      <Calculated fields={fields.data ?? []} custom={deal.custom} />
    </SpecForm>
  );
}

interface Score {
  score: number | null;
  reasons: { about: string; text: string; effect: 'up' | 'down' | 'same' }[];
  won: number;
  lost: number;
}
const EFFECT = { up: 'Helps', down: 'Hurts', same: 'Makes no difference' };

/** How likely an open deal is to be won, going by this workspace's finished deals. */
export function DealScoreCard({ id }: { id: string }) {
  const score = useLoad<Score | null>('dealScore', { id });
  if (score.error !== null) return <ErrorNote error={score.error} />;
  const s = score.data;
  if (s === null) return null;
  return (
    <Card title="Deal score">
      {s.score === null ? (
        <p>
          Not enough history yet. SAM needs at least 20 finished deals, with 5 won and 5 lost,
          before it scores a deal. You have {s.won} won and {s.lost} lost.
        </p>
      ) : (
        <>
          <p>
            <strong className="kpi-value">{s.score}</strong> out of 100
          </p>
          <ul className="list">
            {s.reasons.map((r) => (
              <li key={r.about}>
                <span className={r.effect === 'same' ? 'muted' : r.effect}>
                  {EFFECT[r.effect]}:
                </span>{' '}
                {r.text}
              </li>
            ))}
          </ul>
          <p className="muted small">
            Compared with your own {s.won} won and {s.lost} lost deals. It is a guide, not a
            promise.
          </p>
        </>
      )}
    </Card>
  );
}

/** Who gets the credit for a deal, in percentages. */
export function DealCreditCard({ deal, can }: { deal: Deal; can: Can }) {
  const split = useLoad<{ userId: string; name: string; percent: number }[]>('dealSplit', {
    id: deal.id,
  });
  const team = useTeam();
  const [draft, setDraft] = useState<{ userId: string; percent: string }[] | null>(null);
  const { busy, error, run } = useAction();
  if (split.error !== null) return <ErrorNote error={split.error} />;
  if (split.data === null) return <Loading what="credit" />;
  const saved = split.data;
  const total = (draft ?? []).reduce((n, s) => n + Number(s.percent), 0);
  const save = (shares: { userId: string; percent: number }[]) => {
    void run(() => call('saveDealSplit', { id: deal.id, shares })).then((ok) => {
      if (!ok) return;
      setDraft(null);
      split.reload();
    });
  };
  return (
    <Card title="Who gets the credit">
      {draft === null ? (
        <>
          {saved.length === 0 ? (
            <p>
              {deal.ownerId === null
                ? 'Nobody yet: this deal has no owner.'
                : `${ownerName(team, deal.ownerId)} 100%`}
            </p>
          ) : (
            <ul className="list">
              {saved.map((s) => (
                <li key={s.userId}>
                  {s.name} {s.percent}%
                </li>
              ))}
            </ul>
          )}
          <p className="muted small">Goals and reports by person use these shares.</p>
          {can('saveDealSplit') ? (
            <button
              type="button"
              onClick={() => {
                setDraft(
                  saved.length === 0
                    ? [
                        { userId: deal.ownerId ?? '', percent: '50' },
                        { userId: '', percent: '50' },
                      ]
                    : saved.map((s) => ({ userId: s.userId, percent: String(s.percent) })),
                );
              }}
            >
              Share the credit
            </button>
          ) : null}
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save(draft.map((s) => ({ userId: s.userId, percent: Number(s.percent) })));
          }}
        >
          {draft.map((s, i) => {
            const n = String(i + 1);
            const set = (patch: Partial<typeof s>) => {
              setDraft(draft.map((x, k) => (k === i ? { ...x, ...patch } : x)));
            };
            return (
              <div className="row" key={i}>
                <Field label={`Person ${n}`}>
                  <select
                    required
                    value={s.userId}
                    onChange={(e) => {
                      set({ userId: e.target.value });
                    }}
                  >
                    <option value="">Choose</option>
                    {saved
                      .filter((x) => !team.members.some((m) => m.id === x.userId))
                      .map((x) => (
                        <option key={x.userId} value={x.userId}>
                          {x.name}
                        </option>
                      ))}
                    {team.members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={`Share ${n} (%)`}>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    step="1"
                    required
                    value={s.percent}
                    onChange={(e) => {
                      set({ percent: e.target.value });
                    }}
                  />
                </Field>
                <button
                  type="button"
                  className="small"
                  aria-label={`Remove person ${n}`}
                  onClick={() => {
                    setDraft(draft.filter((_, k) => k !== i));
                  }}
                >
                  ✕
                </button>
              </div>
            );
          })}
          <p className={total === 100 ? 'muted' : 'down'}>
            {total}% shared{total === 100 ? '' : ': it must add up to 100%'}
          </p>
          <ErrorNote error={error} />
          <div className="row">
            <button
              type="button"
              onClick={() => {
                setDraft([...draft, { userId: '', percent: '' }]);
              }}
            >
              Add person
            </button>
            <button type="submit" className="primary" disabled={busy || total !== 100}>
              Save shares
            </button>
            {saved.length === 0 ? null : (
              <button
                type="button"
                onClick={() => {
                  save([]);
                }}
              >
                Give it all to the owner
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setDraft(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}

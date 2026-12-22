import { useState } from 'react';
import { call, money } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Loading, useAction, useLoad } from '../ui.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

/** One goal and how far along it is (core's GoalProgress). */
interface Goal {
  goalId: string | null;
  userId: string | null;
  name: string;
  goalCents: number | null;
  wonCents: number;
  percent: number | null;
  neededCents: number | null;
  openDeals: number;
  weightedCents: number;
}
interface GoalReport {
  month: string;
  currency: string;
  team: Goal;
  people: Goal[];
  unconverted: number;
}

/** A year back and a year ahead, by the same clock the forecast uses (UTC). */
export function months(): { value: string; label: string }[] {
  const now = new Date();
  return Array.from({ length: 25 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i - 12, 1));
    return {
      value: d.toISOString().slice(0, 7),
      label: d.toLocaleDateString(locale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    };
  });
}

export function SalesGoals({ can }: { can: Can }) {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const goals = useLoad<GoalReport>('salesGoals', { month });
  const r = goals.data;
  return (
    <Card
      title="Sales goals"
      actions={
        <select
          aria-label="Goal month"
          value={month}
          onChange={(e) => {
            setMonth(e.target.value);
          }}
        >
          {months().map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      }
    >
      <ErrorNote error={goals.error} />
      {r?.month !== month ? (
        <Loading what="goals" />
      ) : (
        <>
          <ul className="list">
            {[r.team, ...r.people].map((g) => (
              <GoalRow
                key={`${month} ${g.userId ?? 'team'}`}
                goal={g}
                month={month}
                currency={r.currency}
                can={can}
                saved={goals.reload}
              />
            ))}
          </ul>
          {r.unconverted > 0 ? (
            <p className="muted small" role="note">
              {r.unconverted} {r.unconverted === 1 ? 'deal is' : 'deals are'} left out: no exchange
              rate yet. <a href="#/settings">Add rates in Settings</a>
            </p>
          ) : null}
          {can('copyLastGoals') ? (
            <ActionButton
              key={month}
              label="Copy last month's goals"
              run={() => call('copyLastGoals', { month })}
              done={goals.reload}
            />
          ) : null}
        </>
      )}
    </Card>
  );
}

function GoalRow({
  goal: g,
  month,
  currency,
  can,
  saved,
}: {
  goal: Goal;
  month: string;
  currency: string;
  can: Can;
  saved: () => void;
}) {
  const [amount, setAmount] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const cash = (cents: number) => money(cents, currency);
  const done = (ok: boolean) => {
    if (!ok) return;
    setAmount(null);
    saved();
  };
  const progress =
    g.goalCents === null
      ? `${cash(g.wonCents)} won, no goal set`
      : `${cash(g.wonCents)} of ${cash(g.goalCents)} (${String(g.percent ?? 0)}%)`;
  return (
    <li>
      <div className="row between">
        <strong>{g.name}</strong>
        <span>{progress}</span>
        {can('saveGoal') && amount === null ? (
          <button
            type="button"
            className="link"
            aria-label={`${g.goalCents === null ? 'Set' : 'Change'} goal for ${g.name}`}
            onClick={() => {
              setAmount(g.goalCents === null ? '' : String(g.goalCents / 100));
            }}
          >
            {g.goalCents === null ? 'Set goal' : 'Change'}
          </button>
        ) : null}
      </div>
      {g.goalCents === null ? null : (
        <div
          className="bar-track"
          role="progressbar"
          aria-label={`Goal progress for ${g.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, g.percent ?? 0)}
          aria-valuetext={progress}
        >
          <span className="bar" style={{ width: `${String(Math.min(100, g.percent ?? 0))}%` }} />
        </div>
      )}
      <p className="muted small">
        {g.neededCents === null
          ? ''
          : g.neededCents === 0
            ? 'Goal reached. '
            : `${cash(g.neededCents)} to go. `}
        {g.openDeals === 0
          ? 'No open deals due this month.'
          : `${String(g.openDeals)} open ${g.openDeals === 1 ? 'deal' : 'deals'} due, likely worth ${cash(g.weightedCents)}.`}
      </p>
      {amount === null ? null : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() =>
              call('saveGoal', { goal: { userId: g.userId, month, amount: Number(amount) } }),
            ).then(done);
          }}
        >
          <input
            type="number"
            min="1"
            step="0.01"
            required
            aria-label={`Goal for ${g.name} in ${currency}`}
            placeholder={`Amount in ${currency}`}
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
            }}
          />
          <button type="submit" className="primary" disabled={busy}>
            Save goal
          </button>
          {g.goalId === null ? null : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void run(() => call('deleteGoal', { id: g.goalId })).then(done);
              }}
            >
              Remove goal
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setAmount(null);
            }}
          >
            Cancel
          </button>
        </form>
      )}
      <ErrorNote error={error} />
    </li>
  );
}

const CHANGES: Record<string, string> = {
  created: 'New deals',
  forward: 'Moved forward',
  back: 'Moved back',
  won: 'Won',
  lost: 'Lost',
  postponed: 'Close date pushed later',
  amount: 'Amount changed',
};

interface DealChangeReport {
  currency: string;
  groups: {
    change: string;
    count: number;
    totalCents: number;
    deals: { id: string; name: string; cents: number | null }[];
  }[];
  unconverted: number;
}

/** What happened to deals lately: open a line to see which ones. */
export function WhatChanged() {
  const [days, setDays] = useState(7);
  const r = useLoad<DealChangeReport>('dealChanges', { days });
  const groups = r.data?.groups.filter((g) => g.count > 0) ?? [];
  const cash = (cents: number, change: string) =>
    `${change === 'amount' && cents > 0 ? '+' : ''}${money(cents, r.data?.currency ?? '')}`;
  return (
    <Card
      title="What changed"
      actions={
        <select
          aria-label="Changes in"
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
          }}
        >
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
        </select>
      }
    >
      <ErrorNote error={r.error} />
      {r.data !== null && groups.length === 0 ? (
        <Empty>No deals changed in this period.</Empty>
      ) : null}
      {groups.map((g) => (
        <details key={g.change}>
          <summary>
            {CHANGES[g.change] ?? g.change}: {g.count} {g.count === 1 ? 'deal' : 'deals'},{' '}
            {cash(g.totalCents, g.change)}
          </summary>
          <ul className="list">
            {g.deals.map((d) => (
              <li key={d.id} className="row between">
                <a href={`#/deals/${d.id}`}>{d.name}</a>
                <span className="muted">
                  {d.cents === null ? 'no exchange rate' : cash(d.cents, g.change)}
                </span>
              </li>
            ))}
          </ul>
          {g.count > g.deals.length ? (
            <p className="muted small">and {g.count - g.deals.length} more</p>
          ) : null}
        </details>
      ))}
      {(r.data?.unconverted ?? 0) > 0 ? (
        <p className="muted small" role="note">
          Totals leave out {r.data?.unconverted} in a currency with no exchange rate yet.{' '}
          <a href="#/settings">Add rates in Settings</a>
        </p>
      ) : null}
    </Card>
  );
}

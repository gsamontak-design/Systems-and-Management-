/*
 * SAM's marketing bento: growth, pipeline, headline numbers, lead sources and money by month,
 * all from the workspace's own reports.
 *
 * Layout and card styling are inspired by "Finance Bento" and "Analytics Bento" by Roman Vasnev
 * (https://vasnev.art, MIT licence on 21st.dev). This is SAM's own code: the charts are rewritten
 * for SAM's data, brand and stylesheet, with no chart library.
 */
import { useId, useMemo, useState, type PointerEvent } from 'react';
import type { Kpi, ReportResult } from './api.js';
import { useLoad } from './ui.js';
import { locale, say } from './language.js';

const DAYS = 30;
const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const MONTH_NAMES = new Intl.DateTimeFormat(locale(), { month: 'long' });
const SHORT_DATE = new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' });

/** The last 30 days as YYYY-MM-DD keys, oldest first (local dates, like the reports use). */
function lastDays(n: number): string[] {
  const out: string[] = [];
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - (n - 1));
  for (let i = 0; i < n; i++) {
    out.push(
      `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    );
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function byKey(r: ReportResult | null): Map<string, number> {
  return new Map((r?.rows ?? []).map((x) => [x.key, x.value]));
}

/** A smooth line through points (Catmull-Rom turned into cubic Béziers). */
function smooth(pts: [number, number][]): string {
  if (pts.length === 0) return '';
  let d = `M${pts[0]?.[0].toFixed(1) ?? '0'} ${pts[0]?.[1].toFixed(1) ?? '0'}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    if (p0 === undefined || p1 === undefined || p2 === undefined || p3 === undefined) continue;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += `C${(c1[0] ?? 0).toFixed(1)} ${(c1[1] ?? 0).toFixed(1)} ${(c2[0] ?? 0).toFixed(1)} ${(c2[1] ?? 0).toFixed(1)} ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

const SERIES = [
  { key: 'contacts', label: 'New contacts', color: 'var(--bento-a)' },
  { key: 'forms', label: 'Form sign-ups', color: 'var(--bento-b)' },
  { key: 'opens', label: 'Emails opened', color: 'var(--bento-c)' },
] as const;

/** Growth: new contacts, form sign-ups and email opens per day, stacked. */
function Growth({ change }: { change: number | null }) {
  const contacts = useLoad<ReportResult>('report', {
    definition: { object: 'contacts', groupBy: 'day', period: 'last_30_days' },
  });
  const forms = useLoad<ReportResult>('report', {
    definition: {
      object: 'events',
      groupBy: 'day',
      period: 'last_30_days',
      where: { type: 'form.submitted' },
    },
  });
  const opens = useLoad<ReportResult>('report', {
    definition: {
      object: 'events',
      groupBy: 'day',
      period: 'last_30_days',
      where: { type: 'email.opened' },
    },
  });
  const [hover, setHover] = useState<number | null>(null);
  const days = useMemo(() => lastDays(DAYS), []);
  const values = useMemo(() => {
    const maps = [byKey(contacts.data), byKey(forms.data), byKey(opens.data)];
    return days.map((d) => maps.map((m) => m.get(d) ?? 0));
  }, [days, contacts.data, forms.data, opens.data]);

  const W = 640;
  const H = 170;
  const top = Math.max(4, ...values.map((v) => v.reduce((a, b) => a + b, 0)));
  const x = (i: number) => (i / (DAYS - 1)) * W;
  const y = (v: number) => H - (v / top) * (H - 12);
  // Stack the three series: each band sits on top of the ones before it.
  const bands = SERIES.map((_, s) => {
    const upper = values.map((v, i): [number, number] => [
      x(i),
      y(v.slice(0, s + 1).reduce((a, b) => a + b, 0)),
    ]);
    const lower = values.map((v, i): [number, number] => [
      x(i),
      y(v.slice(0, s).reduce((a, b) => a + b, 0)),
    ]);
    const back = [...lower].reverse();
    const edge = smooth(upper);
    const floor = smooth(back).replace(/^M/, 'L');
    return { edge, area: `${edge}${floor}Z` };
  });
  const total = contacts.data?.total ?? 0;
  const at = hover === null ? null : values[hover];
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - box.left) / box.width) * (DAYS - 1));
    setHover(Math.max(0, Math.min(DAYS - 1, i)));
  };

  return (
    <section className="bento-card bento-ink bento-growth" aria-label="Growth">
      <div className="bento-glow" aria-hidden="true" />
      <div className="bento-head">
        <div>
          <p className="bento-cap">Growth · last 30 days</p>
          <p className="bento-big">
            {total.toLocaleString(locale())}
            <span className="bento-unit">new contacts</span>
          </p>
        </div>
        {change === null ? null : (
          <span className={`bento-delta ${change >= 0 ? 'up' : 'down'}`}>
            {change >= 0 ? '+' : '−'}
            {Math.abs(change)}%
          </span>
        )}
      </div>
      <ul className="bento-legend">
        {SERIES.map((s, i) => (
          <li key={s.key}>
            <span className="bento-swatch" style={{ background: s.color }} />
            {s.label}
            {at === null || at === undefined ? null : <strong>{at[i]}</strong>}
          </li>
        ))}
        <li className="bento-when">
          {hover === null
            ? 'Point at the chart'
            : SHORT_DATE.format(new Date(`${days[hover] ?? ''}T12:00`))}
        </li>
      </ul>
      <svg
        className="bento-stream"
        viewBox={`0 0 ${String(W)} ${String(H)}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`New contacts, form sign-ups and email opens per day. ${String(total)} new contacts in 30 days.`}
        onPointerMove={onMove}
        onPointerLeave={() => {
          setHover(null);
        }}
      >
        {bands
          .map((b, i) => (
            <g key={SERIES[i]?.key}>
              <path d={b.area} fill={SERIES[i]?.color} opacity={0.22} />
              <path
                d={b.edge}
                fill="none"
                stroke={SERIES[i]?.color}
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))
          .reverse()}
        {hover === null ? null : (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1="0"
            y2={H}
            className="bento-cursor"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </section>
  );
}

/** Open deals by stage as a half-ring gauge. */
function Pipeline() {
  const deals = useLoad<ReportResult>('report', {
    definition: {
      object: 'deals',
      measure: 'sum',
      field: 'amount',
      groupBy: 'stage',
      where: { outcome: 'open' },
      period: 'all_time',
    },
  });
  const rows = deals.data?.rows ?? [];
  const sum = rows.reduce((a, r) => a + r.value, 0);
  const colors = ['var(--bento-a)', 'var(--bento-b)', 'var(--bento-c)', 'var(--bento-d)'];
  const R = 80;
  const len = Math.PI * R;
  let offset = 0;
  return (
    <section className="bento-card bento-pipeline" aria-label="Pipeline">
      <p className="bento-cap">Open pipeline</p>
      <div className="bento-gauge">
        <svg
          viewBox="0 0 200 110"
          role="img"
          aria-label={`Open deals worth ${deals.data?.totalText ?? 'nothing yet'}`}
        >
          <path
            d={`M20 100 A${String(R)} ${String(R)} 0 0 1 180 100`}
            className="bento-track"
            strokeWidth="16"
            fill="none"
            strokeLinecap="round"
          />
          {sum === 0
            ? null
            : rows.slice(0, 4).map((r, i) => {
                const part = (r.value / sum) * len;
                const el = (
                  <path
                    key={r.key}
                    d={`M20 100 A${String(R)} ${String(R)} 0 0 1 180 100`}
                    stroke={colors[i]}
                    strokeWidth="16"
                    fill="none"
                    strokeDasharray={`${String(Math.max(part - 3, 0.1))} ${String(len)}`}
                    strokeDashoffset={-offset}
                  />
                );
                offset += part;
                return el;
              })}
        </svg>
        <div className="bento-gauge-value">
          <strong>{deals.data?.totalText ?? '—'}</strong>
          <span>in open deals</span>
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="bento-empty">No open deals yet.</p>
      ) : (
        <ul className="bento-rows">
          {rows.slice(0, 4).map((r, i) => (
            <li key={r.key}>
              <span>
                <span className="bento-swatch" style={{ background: colors[i] }} />
                {r.key}
              </span>
              <span className="bento-mono">{r.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Contacts by where they came from, in the chosen period. */
function Sources({ period }: { period: string }) {
  const sources = useLoad<ReportResult>('report', {
    definition: { object: 'contacts', groupBy: 'source', period, limit: 6 },
  });
  const rows = sources.data?.rows ?? [];
  const top = Math.max(1, ...rows.map((r) => r.value));
  return (
    <section className="bento-card bento-sources" aria-label="Lead sources">
      <p className="bento-cap">Where leads come from</p>
      {rows.length === 0 ? (
        <p className="bento-empty">No new contacts in this period.</p>
      ) : (
        <ul className="bento-bars">
          {rows.map((r) => (
            <li key={r.key}>
              <span className="bento-bar-label">{r.key}</span>
              <span className="bento-bar-track">
                <span
                  className="bento-bar"
                  style={{ transform: `scaleX(${String(r.value / top)})` }}
                />
              </span>
              <span className="bento-mono">{r.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Money in per month, this year or last year. */
function Seasonality() {
  const [year, setYear] = useState<'this_year' | 'last_year'>('this_year');
  const id = useId();
  const pay = useLoad<ReportResult>('report', {
    definition: {
      object: 'payments',
      measure: 'sum',
      field: 'amount',
      groupBy: 'month',
      period: year,
    },
  });
  const [hover, setHover] = useState<number | null>(null);
  const months = Array.from({ length: 12 }, (_, i) => {
    const row = pay.data?.rows.find((r) => r.key.slice(5, 7) === String(i + 1).padStart(2, '0'));
    return { value: row?.value ?? 0, text: row?.text ?? null };
  });
  const top = Math.max(1, ...months.map((m) => m.value));
  const shown = hover === null ? null : months[hover];
  const now = new Date();
  return (
    <section className="bento-card bento-season" aria-label="Money in by month">
      <div className="bento-head">
        <div>
          <p className="bento-cap">Money in by month</p>
          <p className="bento-mid">
            {shown === null || shown === undefined || hover === null
              ? (pay.data?.totalText ?? '—')
              : `${MONTH_NAMES.format(new Date(2000, hover, 1))}: ${shown.text ?? 'nothing'}`}
          </p>
        </div>
        <div className="bento-seg" role="group" aria-label="Year">
          <span
            className="bento-seg-pill"
            data-at={year === 'this_year' ? '0' : '1'}
            aria-hidden="true"
          />
          <button
            type="button"
            aria-pressed={year === 'this_year'}
            onClick={() => {
              setYear('this_year');
            }}
          >
            {now.getFullYear()}
          </button>
          <button
            type="button"
            aria-pressed={year === 'last_year'}
            onClick={() => {
              setYear('last_year');
            }}
          >
            {now.getFullYear() - 1}
          </button>
        </div>
      </div>
      <div
        className="bento-cols"
        id={id}
        onPointerLeave={() => {
          setHover(null);
        }}
      >
        {months.map((m, i) => (
          <div
            key={i}
            className={`bento-col ${hover === i ? 'on' : ''}`}
            onPointerEnter={() => {
              setHover(i);
            }}
          >
            <span
              className="bento-col-bar"
              style={{ transform: `scaleY(${String(Math.max(m.value / top, 0.02))})` }}
            />
            <span className="bento-col-label">{MONTHS[i]}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

const TILES = ['revenue', 'emailsSent', 'openRate', 'clickRate'];

/** The dashboard under the chat on Home. */
export function MarketingBento({ kpis, period }: { kpis: Kpi[]; period: string }) {
  const tiles = TILES.map((key) => kpis.find((k) => k.key === key)).filter(
    (k): k is Kpi => k !== undefined,
  );
  const newContacts = kpis.find((k) => k.key === 'newContacts');
  return (
    <div className="bento">
      <Growth change={newContacts?.change ?? null} />
      <Pipeline />
      {tiles.map((k, i) => (
        <section key={k.key} className={`bento-card bento-tile ${i === 0 ? 'bento-solid' : ''}`}>
          <p className="bento-cap">{say(k.label)}</p>
          <p className="bento-tile-value">{k.text}</p>
          {k.change === null ? (
            <span className="bento-note">No earlier figure</span>
          ) : (
            <span className={`bento-delta ${k.change >= 0 ? 'up' : 'down'}`}>
              {k.change >= 0 ? '+' : '−'}
              {Math.abs(k.change)}% vs before
            </span>
          )}
        </section>
      ))}
      <Sources period={period} />
      <Seasonality />
    </div>
  );
}

import type { Ctx } from '../crm/context.js';
import { timestamp } from '../crm/context.js';
import { businessDays } from '../crm/filters.js';
import { recordEvent } from '../events/events.js';
import { convertedSql, PAYMENT_KEPT } from '../revenue/currency.js';
import { defaultCurrency, formatMoney } from '../revenue/money.js';
import { wallTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { unusual } from '../util/unusual.js';

/**
 * Once a day SAM looks at yesterday next to the same weekday in the eight weeks before, and
 * tells the owners when a number is far off. It stays quiet while there is too little to go
 * on, and doesn't say the same thing again within a week.
 */
const SAMPLE = (kind: string, id: string) =>
  `NOT EXISTS (SELECT 1 FROM sample_records s WHERE s.kind = '${kind}' AND s.record_id = ${id})`;

const METRICS: Record<string, { label: string; sql: (ctx: Ctx) => string }> = {
  // People added from a file say nothing about how a day went.
  newContacts: {
    label: 'New contacts',
    sql: () => `SELECT created_at AS at, 1 AS n FROM contacts
      WHERE coalesce(source, '') NOT LIKE '%import%' AND ${SAMPLE('contact', 'contacts.id')}`,
  },
  formSignUps: {
    label: 'Forms filled in',
    sql: () => "SELECT occurred_at AS at, 1 AS n FROM events WHERE type = 'form.submitted'",
  },
  bookings: {
    label: 'Bookings made',
    sql: () => "SELECT occurred_at AS at, 1 AS n FROM events WHERE type = 'booking.created'",
  },
  newTickets: {
    label: 'Support requests',
    sql: () =>
      `SELECT created_at AS at, 1 AS n FROM tickets WHERE ${SAMPLE('ticket', 'tickets.id')}`,
  },
  payments: {
    label: 'Payments received',
    sql: () => 'SELECT paid_at AS at, 1 AS n FROM payments',
  },
  moneyIn: {
    label: 'Money in',
    sql: (ctx) =>
      `SELECT p.paid_at AS at, ${convertedSql(ctx, PAYMENT_KEPT('p'), 'i.currency', 'substr(p.paid_at, 1, 10)', defaultCurrency(ctx))} AS n
       FROM payments p JOIN invoices i ON i.id = p.invoice_id`,
  },
};

const KEY = 'number_alerts';
interface State {
  on: boolean;
  /** The last day that was looked at. */
  day: string;
}
function state(ctx: Ctx): State {
  const raw = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY) as
    string | undefined;
  return raw === undefined ? { on: true, day: '' } : (JSON.parse(raw) as State);
}
const store = (ctx: Ctx, s: State) =>
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(s));

export function setNumberAlerts(ctx: Ctx, on: boolean): void {
  store(ctx, { ...state(ctx), on });
}

const DAY = 86_400_000;
const WEEKS = 8;
const back = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);

/** Looks at yesterday, once, from 6 in the morning on. Returns how many numbers stood out. */
export function checkNumbers(ctx: Ctx): number {
  const s = state(ctx);
  const now = wallTime(ctx.now(), getSettings(ctx)?.timezone ?? 'UTC');
  const two = (n: number) => String(n).padStart(2, '0');
  const today = `${String(now.y)}-${two(now.m)}-${two(now.d)}`;
  const day = back(today, 1);
  if (!s.on || s.day >= day || now.h < 6) return 0;
  return ctx.db.transaction(() => {
    store(ctx, { ...s, day });
    let found = 0;
    for (const [metric, { label, sql }] of Object.entries(METRICS)) {
      const of = (d: string) => {
        const [start, end] = businessDays(ctx, d, d);
        return (
          (ctx.db
            .prepare(`SELECT sum(n) FROM (${sql(ctx)}) WHERE at >= ? AND at < ?`)
            .pluck()
            .get(start, end) as number | null) ?? 0
        );
      };
      const first = ctx.db
        .prepare(`SELECT min(at) FROM (${sql(ctx)})`)
        .pluck()
        .get() as string | null;
      if (first === null) continue;
      const earlier: number[] = [];
      for (let week = 1; week <= WEEKS; week++) {
        const d = back(day, week * 7);
        // Weeks from before the business used this don't count as quiet weeks.
        if (businessDays(ctx, d, d)[0] >= first) earlier.push(of(d));
      }
      const money = metric === 'moneyIn';
      const value = of(day);
      // Money is looked at in whole units, or a few cents would count for a lot.
      const odd = unusual(
        money ? value / 100 : value,
        earlier.map((n) => (money ? n / 100 : n)),
      );
      if (odd === null) continue;
      const usual = money ? Math.round(odd.usual * 100) : odd.usual;
      const same = ctx.db
        .prepare('SELECT 1 FROM number_alerts WHERE metric = ? AND direction = ? AND day > ?')
        .get(metric, odd.direction, back(day, 7));
      if (same !== undefined) continue;
      ctx.db
        .prepare(
          'INSERT OR IGNORE INTO number_alerts (metric, day, direction, value, usual, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(metric, day, odd.direction, value, usual, timestamp(ctx));
      const show = (n: number) => (money ? formatMoney(n, defaultCurrency(ctx)) : String(n));
      recordEvent(ctx, {
        type: 'number.unusual',
        anonymousId: `number:${metric}`,
        source: 'system',
        properties: {
          label,
          direction: odd.direction,
          day,
          value: show(value),
          usual: show(usual),
        },
      });
      found++;
    }
    return found;
  })();
}

export interface NumberAlert {
  label: string;
  day: string;
  direction: 'up' | 'down';
  text: string;
  usualText: string;
}

/** The last ones that stood out, newest first, and whether SAM keeps looking. */
export function numberAlerts(ctx: Ctx): { on: boolean; alerts: NumberAlert[] } {
  const rows = ctx.db
    .prepare('SELECT * FROM number_alerts ORDER BY day DESC, metric LIMIT 20')
    .all() as {
    metric: string;
    day: string;
    direction: 'up' | 'down';
    value: number;
    usual: number;
  }[];
  const show = (metric: string, n: number) =>
    metric === 'moneyIn' ? formatMoney(n, defaultCurrency(ctx)) : String(n);
  return {
    on: state(ctx).on,
    alerts: rows.map((r) => ({
      label: METRICS[r.metric]?.label ?? r.metric,
      day: r.day,
      direction: r.direction,
      text: show(r.metric, r.value),
      usualText: show(r.metric, r.usual),
    })),
  };
}

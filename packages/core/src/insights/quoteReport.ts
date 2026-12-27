import type { Ctx } from '../crm/context.js';
import { toHomeCents } from '../revenue/currency.js';
import { defaultCurrency } from '../revenue/money.js';
import { businessPeriod } from '../revenue/taxReport.js';
import type { PeriodInput } from './period.js';

/** What became of the quotes sent in a period, and which of them still wait. */
export interface QuoteReport {
  from: string;
  to: string;
  currency: string;
  counts: Record<'sent' | 'opened' | 'waiting' | 'won' | 'lost' | 'expired', number>;
  wonCents: number;
  waitingCents: number;
  /** Won out of won, lost and expired, by who looks after the customer, product and size. */
  by: Record<'person' | 'service' | 'price', WinRate[]>;
  waiting: { id: string; number: number; title: string; name: string | null; cents: number; days: number; opened: boolean }[]; // prettier-ignore
}
export interface WinRate {
  name: string;
  won: number;
  lost: number;
  percent: number;
}

interface Row {
  id: string;
  number: number;
  title: string;
  status: 'sent' | 'accepted' | 'declined' | 'expired';
  name: string | null;
  owner: string | null;
  total_cents: number;
  currency: string;
  sent_at: string;
  opened_at: string | null;
}

export function quoteReport(ctx: Ctx, input: PeriodInput = {}): QuoteReport {
  const { from, to } = businessPeriod(ctx, input);
  const currency = defaultCurrency(ctx);
  const rows = ctx.db
    .prepare(
      `SELECT q.id, q.number, q.title, q.status, q.total_cents, q.currency, q.sent_at, q.opened_at,
         coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), c.email, co.name) AS name,
         u.name AS owner
       FROM quotes q LEFT JOIN contacts c ON c.id = q.contact_id
         LEFT JOIN companies co ON co.id = q.company_id LEFT JOIN deals d ON d.id = q.deal_id
         LEFT JOIN users u ON u.id = coalesce(d.owner_id, c.owner_id)
       WHERE q.sent_at IS NOT NULL AND q.status <> 'draft' AND substr(q.sent_at, 1, 10) BETWEEN ? AND ?
       ORDER BY q.sent_at`,
    )
    .all(from, to) as Row[];
  const products = ctx.db
    .prepare('SELECT DISTINCT name FROM line_items WHERE quote_id = ? AND picked = 1')
    .pluck();
  const cents = (r: Row) => toHomeCents(ctx, r.total_cents, r.currency) ?? 0;
  const of = (status: Row['status']) => rows.filter((r) => r.status === status);
  const rates = (names: (r: Row) => string[]): WinRate[] => {
    const all = new Map<string, WinRate>();
    for (const r of rows) {
      if (r.status === 'sent') continue;
      for (const name of names(r)) {
        const w = all.get(name) ?? { name, won: 0, lost: 0, percent: 0 };
        w[r.status === 'accepted' ? 'won' : 'lost']++;
        w.percent = Math.round((w.won * 100) / (w.won + w.lost));
        all.set(name, w);
      }
    }
    return [...all.values()].sort((a, b) => b.won + b.lost - a.won - a.lost).slice(0, 20);
  };
  const SIZES: [number, string][] = [
    [50_000, 'Up to 500'],
    [200_000, '500 to 2,000'],
    [1_000_000, '2,000 to 10,000'],
    [Infinity, 'Over 10,000'],
  ];
  const now = ctx.now().getTime();
  const sum = (list: Row[]) => list.reduce((n, r) => n + cents(r), 0);
  return {
    from,
    to,
    currency,
    counts: {
      sent: rows.length,
      opened: rows.filter((r) => r.opened_at !== null).length,
      waiting: of('sent').length,
      won: of('accepted').length,
      lost: of('declined').length,
      expired: of('expired').length,
    },
    wonCents: sum(of('accepted')),
    waitingCents: sum(of('sent')),
    by: {
      person: rates((r) => [r.owner ?? 'Nobody']),
      service: rates((r) => products.all(r.id) as string[]),
      price: rates((r) => [SIZES.find(([most]) => cents(r) <= most)?.[1] ?? '']),
    },
    waiting: of('sent').map((r) => ({
      id: r.id,
      number: r.number,
      title: r.title,
      name: r.name,
      cents: cents(r),
      days: Math.floor((now - Date.parse(r.sent_at)) / 86_400_000),
      opened: r.opened_at !== null,
    })),
  };
}

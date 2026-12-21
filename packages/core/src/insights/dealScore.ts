import type { Ctx } from '../crm/context.js';
import { getDeal } from '../crm/deals.js';
import { getStage } from '../crm/pipelines.js';
import { DEAL_DAY, convertedSql } from '../revenue/currency.js';

/**
 * How likely a deal is to be won, 0 to 100, from this business's own finished deals and nothing
 * else. Each fact about the deal (stage, age, activity, size, next step) is compared with how
 * finished deals like it ended, and every comparison is shown. With too few finished deals
 * there is no score.
 */
export const SCORE_NEEDS = { won: 5, lost: 5, closed: 20 };
/** A comparison needs this many finished deals behind it, or it is left out. */
const GROUP_NEEDS = 5;
const RECENT_DAYS = 14;

export interface DealFacts {
  /** The stages it has been in. */
  stages: string[];
  /** Days from being added until it closed, or until now. */
  days: number;
  /** Anything heard or written down in the last two weeks (before it closed, or before now). */
  active: boolean;
  /** In the home currency; null when there is no amount or exchange rate. */
  cents: number | null;
  /** Whether a to-do was waiting. */
  nextStep: boolean;
}
export type FinishedDeal = DealFacts & { won: boolean };

export interface ScoreReason {
  about: 'stage' | 'age' | 'activity' | 'size' | 'nextStep';
  text: string;
  effect: 'up' | 'down' | 'same';
}

export interface DealScore {
  /** Null when there isn't enough history. */
  score: number | null;
  reasons: ScoreReason[];
  won: number;
  lost: number;
}

const percent = (won: number, all: number) => `${String(Math.round((won / all) * 100))}%`;
const odds = (p: number) => Math.log(p / (1 - p));

/** The score itself: only arithmetic, so the same facts always give the same answer. */
export function scoreDeal(
  history: readonly FinishedDeal[],
  deal: DealFacts,
  stage: { id: string; name: string },
): DealScore {
  const won = history.filter((h) => h.won).length;
  const lost = history.length - won;
  if (won < SCORE_NEEDS.won || lost < SCORE_NEEDS.lost || history.length < SCORE_NEEDS.closed) {
    return { score: null, reasons: [], won, lost };
  }
  const usual = won / history.length;
  let total = odds(usual);
  const reasons: ScoreReason[] = [];
  const compare = (
    about: ScoreReason['about'],
    group: string,
    alike: (h: FinishedDeal) => boolean,
  ) => {
    const like = history.filter(alike);
    if (like.length < GROUP_NEEDS) return;
    const wins = like.filter((h) => h.won).length;
    // Pulled towards the usual rate, so a handful of deals can't decide everything.
    const rate = (wins + usual * 4) / (like.length + 4);
    const change = odds(rate) - odds(usual);
    total += change;
    reasons.push({
      about,
      text: `${group}: ${percent(wins, like.length)} won (${String(wins)} of ${String(like.length)}); usually ${percent(won, history.length)}`,
      effect: Math.abs(change) < 0.1 ? 'same' : change > 0 ? 'up' : 'down',
    });
  };

  compare('stage', `Deals that reached ${stage.name}`, (h) => h.stages.includes(stage.id));
  compare(
    'age',
    `Deals still open after ${String(deal.days)} ${deal.days === 1 ? 'day' : 'days'}`,
    (h) => h.days >= deal.days,
  );
  compare(
    'activity',
    deal.active ? 'Deals with activity in two weeks' : 'Deals that went quiet for two weeks',
    (h) => h.active === deal.active,
  );
  const sizes = history.flatMap((h) => (h.cents === null ? [] : [h.cents])).sort((a, b) => a - b);
  if (deal.cents !== null && sizes.length > 0) {
    const small = sizes[Math.floor(sizes.length / 3)] ?? 0;
    const big = sizes[Math.floor((sizes.length * 2) / 3)] ?? 0;
    const size = (c: number) => (c < small ? 'Smaller' : c < big ? 'Middle-sized' : 'Bigger');
    const own = size(deal.cents);
    compare('size', `${own} deals`, (h) => h.cents !== null && size(h.cents) === own);
  }
  compare(
    'nextStep',
    deal.nextStep ? 'Deals with a next step planned' : 'Deals with no next step planned',
    (h) => h.nextStep === deal.nextStep,
  );
  const p = 1 / (1 + Math.exp(-total));
  return { score: Math.min(99, Math.max(1, Math.round(p * 100))), reasons, won, lost };
}

interface Row {
  stages: string | null;
  days: number;
  active: number;
  cents: number | null;
  next_step: number;
  outcome: string;
}

/** Facts about deals `d` as they stood at the SQL time `at`. */
function factsSql(ctx: Ctx, at: string): string {
  const recent = `strftime('%Y-%m-%dT%H:%M:%fZ', ${at}, '-${String(RECENT_DAYS)} days')`;
  return `SELECT s.outcome,
      (SELECT group_concat(DISTINCT h.to_stage_id) FROM deal_stage_history h WHERE h.deal_id = d.id) AS stages,
      max(0, CAST(julianday(${at}) - julianday(d.created_at) AS INTEGER)) AS days,
      (EXISTS (SELECT 1 FROM notes n WHERE n.deal_id = d.id AND n.created_at >= ${recent} AND n.created_at <= ${at})
        OR EXISTS (SELECT 1 FROM events e WHERE e.contact_id = d.contact_id
          AND e.occurred_at >= ${recent} AND e.occurred_at <= ${at}
          AND e.type IN ('email.replied', 'email.clicked', 'chat.received', 'booking.created',
                         'form.submitted', 'survey.answered'))) AS active,
      EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id = d.id AND t.created_at <= ${at}
        AND (t.completed_at IS NULL OR t.completed_at >= ${at})) AS next_step,
      ${convertedSql(ctx, 'd.amount_cents', 'd.currency', DEAL_DAY('d'))} AS cents
    FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id`;
}

const facts = (r: Row): DealFacts => ({
  stages: r.stages?.split(',') ?? [],
  days: r.days,
  active: r.active === 1,
  cents: r.cents === null ? null : Math.round(r.cents),
  nextStep: r.next_step === 1,
});

/** An open deal's score; null for one that is already won or lost. */
export function dealScore(ctx: Ctx, dealId: string): DealScore | null {
  const deal = getDeal(ctx, dealId);
  const stage = getStage(ctx, deal.stageId);
  if (stage.outcome !== 'open') return null;
  // The newest finished deals say most about how things go now, and keep this quick.
  const history = ctx.db
    .prepare(
      `${factsSql(ctx, 'd.closed_at')} WHERE d.archived_at IS NULL AND s.outcome <> 'open'
         AND d.closed_at IS NOT NULL ORDER BY d.closed_at DESC LIMIT 1000`,
    )
    .all() as Row[];
  const own = ctx.db
    .prepare(`${factsSql(ctx, '@now')} WHERE d.id = @id`)
    .get({ now: ctx.now().toISOString(), id: deal.id }) as Row;
  return scoreDeal(
    history.map((r) => ({ ...facts(r), won: r.outcome === 'won' })),
    facts(own),
    stage,
  );
}

import { pageTestVerdict } from '../forms/pageTests.js';

/** What a test of two or more subject lines shows so far. */
export interface SubjectVerdict {
  /** "clear" only when one is ahead of every other by more than luck would explain. */
  verdict: 'too_little' | 'unclear' | 'clear';
  /** The one opened most, whether or not that is clear. */
  best: string;
}

/**
 * The more subject lines are compared, the likelier it is that one looks best by luck, so
 * the bar rises with the number of pairs (95% for the whole test, shared between them).
 */
const BAR: Record<number, number> = { 2: 1.96, 3: 2.394, 4: 2.638, 5: 2.807 };

export function subjectVerdict(
  results: readonly { subject: string; sent: number; opened: number }[],
): SubjectVerdict | null {
  if (results.length < 2) return null;
  const rate = (r: { sent: number; opened: number }) => (r.sent === 0 ? 0 : r.opened / r.sent);
  const [best, ...others] = [...results].sort((a, b) => rate(b) - rate(a));
  /* v8 ignore next -- there are at least two */
  if (best === undefined) return null;
  const bar = BAR[results.length] ?? 3;
  const seen = (r: { sent: number; opened: number }) => ({ views: r.sent, signUps: r.opened });
  const all = others.map((o) => pageTestVerdict(seen(o), seen(best), bar));
  return {
    best: best.subject,
    verdict: all.includes('too_little')
      ? 'too_little'
      : all.every((v) => v === 'b')
        ? 'clear'
        : 'unclear',
  };
}

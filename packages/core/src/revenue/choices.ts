import { SamError } from '../errors.js';
import type { LineItem, NewLine, Totals } from './lines.js';
import { totalsOf } from './lines.js';

/**
 * Lines the customer picks on a quote: optional extras, and packages ("choose one" groups).
 * The seller sets what is picked to begin with; what the customer picks is checked here.
 */

/** The groups of packages on a quote, in order. */
export function choiceGroups<L extends NewLine>(lines: L[]): L[][] {
  const groups = new Map<string, L[]>();
  for (const l of lines) {
    if (l.choice == null) continue;
    groups.set(l.choice, [...(groups.get(l.choice) ?? []), l]);
  }
  return [...groups.values()];
}

export const hasChoices = (lines: NewLine[]) => lines.some((l) => l.optional === true);

/** Checks a quote's optional lines. A group with nothing picked starts with its first package. */
export function checkChoices(lines: NewLine[]): NewLine[] {
  const starts = new Set<NewLine>();
  for (const group of choiceGroups(lines)) {
    const name = group[0]?.choice ?? '';
    if (group.length < 2) {
      throw new SamError('VALIDATION', `Give "${name}" at least two packages to choose from`);
    }
    const picked = group.filter((l) => l.picked === true);
    if (picked.length > 1) {
      throw new SamError('VALIDATION', `Only one package of "${name}" can be picked to begin with`);
    }
    if (picked.length === 0 && group[0] !== undefined) starts.add(group[0]);
  }
  // The online page's form takes at most this many.
  if (lines.filter((l) => l.optional === true).length > 40) {
    throw new SamError('VALIDATION', 'A quote can have at most 40 optional lines');
  }
  const out = lines.map((l) => (starts.has(l) ? { ...l, picked: true } : l));
  if (out.every((l) => l.picked === false)) {
    throw new SamError('VALIDATION', 'Keep at least one line that is part of the quote');
  }
  return out;
}

/** The quote's lines with the customer's picks (ids of optional lines) in place of the seller's. */
export function applyPicks(lines: LineItem[], picks: string[]): LineItem[] {
  const wanted = new Set(picks);
  for (const id of wanted) {
    if (!lines.some((l) => l.id === id && l.optional === true)) {
      throw new SamError('VALIDATION', 'One of the picked lines is not a choice on this quote');
    }
  }
  const out = lines.map((l) => (l.optional === true ? { ...l, picked: wanted.has(l.id) } : l));
  for (const group of choiceGroups(out)) {
    if (group.filter((l) => l.picked === true).length !== 1) {
      throw new SamError('VALIDATION', `Choose one of "${group[0]?.choice ?? ''}"`);
    }
  }
  if (out.every((l) => l.picked === false)) {
    throw new SamError('VALIDATION', 'Choose at least one line');
  }
  return out;
}

/** The lines that were taken, as plain lines for an invoice or an order. */
export function chosenLines<L extends NewLine>(
  lines: L[],
): Omit<L, 'optional' | 'picked' | 'choice'>[] {
  return lines
    .filter((l) => l.picked !== false)
    .map(({ optional: _o, picked: _p, choice: _c, ...l }) => l);
}

/**
 * The totals to hold against the approval rule: as it stands, the dearest set a customer could
 * pick, and the set with the most discount past `percent`. Without this a big discount could hide
 * in an optional line.
 */
export function worstTotals(lines: NewLine[], percent: number | null): Totals[] {
  if (!hasChoices(lines)) return [totalsOf(lines)];
  const pickBy = (score: (l: NewLine) => number): Totals => {
    const best = new Set(
      choiceGroups(lines).map((g) => g.reduce((a, b) => (score(b) > score(a) ? b : a))),
    );
    return totalsOf(
      lines
        .filter((l) => l.optional !== true || (l.choice == null ? score(l) > 0 : best.has(l)))
        .map((l) => ({ ...l, picked: true })),
    );
  };
  const over = (l: NewLine) => {
    const gross = Math.round(l.quantity * l.unitPriceCents);
    return gross - l.netCents - (gross * (percent ?? 0)) / 100;
  };
  return [totalsOf(lines), pickBy((l) => l.netCents + l.taxCents), pickBy(over)];
}

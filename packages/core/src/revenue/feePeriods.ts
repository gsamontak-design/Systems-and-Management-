/**
 * Which late fee periods (0, 1, 2, ...) are due for an invoice `daysLate` days past its due date.
 * Period 0 falls on the first day after the grace days, the next ones every `everyDays` (null:
 * only once). Periods from before the rule was turned on, `daysOn` days ago, are left out.
 */
export function feePeriods(
  daysLate: number,
  graceDays: number,
  everyDays: number | null,
  daysOn: number,
): number[] {
  const due: number[] = [];
  const step = everyDays ?? Infinity;
  for (let k = 0, day = graceDays + 1; day <= daysLate; k += 1, day += step) {
    if (daysLate - day <= daysOn) due.push(k);
  }
  return due;
}

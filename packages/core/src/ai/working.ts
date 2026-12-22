/**
 * What the AI did to answer, in plain words with the time each part took, for the person
 * who wants to check its working.
 */
export interface WorkStep {
  /** e.g. "Looked up contacts: Ann Lee". */
  what: string;
  /** e.g. "3 found", or why it did not work. */
  note: string | null;
  ok: boolean;
  ms: number;
}

const WORDS: Record<string, string> = {
  find_contacts: 'Looked up contacts',
  get_contact: 'Opened the contact',
  list_tasks: 'Looked at the to-dos',
  list_tickets: 'Looked at the support tickets',
  search_help: 'Searched the help articles and files',
  money_owed: 'Added up what customers owe',
  exchange_rates: 'Looked up exchange rates',
  next_steps: 'Worked out the next steps',
  recurring_revenue: 'Added up the subscriptions',
  business_numbers: 'Worked out the business numbers',
  hot_leads: 'Looked up the hottest leads',
  sales_forecast: 'Worked out the sales forecast',
  marketing_results: 'Looked at the marketing results',
  find_records: 'Looked up records',
  draft_workflow: 'Prepared an automation',
};

const words = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number'
    ? String(v)
    : typeof v === 'object' && v !== null
      ? Object.values(v).map(words).filter(Boolean).join(', ')
      : '';

/** How many things a lookup found, when its answer has a list. */
function found(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const lists = Object.values(result).filter((v): v is unknown[] => Array.isArray(v));
  if (lists.length === 0) return null;
  const n = lists.reduce((sum, l) => sum + l.length, 0);
  return n === 0 ? 'nothing found' : `${String(n)} found`;
}

/** One use of a tool, in plain words. */
export function describeWork(
  step: { tool: string; args: unknown; ok: boolean; result: unknown },
  kind: 'read' | 'write' | undefined,
  ms: number,
): WorkStep {
  const name = step.tool.replaceAll('_', ' ');
  if (kind === 'write') {
    return step.ok
      ? { what: `Prepared a change: ${String(step.result)}`, note: null, ok: true, ms }
      : { what: `Tried to prepare a change (${name})`, note: String(step.result), ok: false, ms };
  }
  const about = kind === undefined ? '' : words(step.args).slice(0, 120);
  return {
    what: `${WORDS[step.tool] ?? `Used “${name}”`}${about === '' ? '' : `: ${about}`}`,
    // A single record opened has lists inside it, but found nothing.
    note: !step.ok ? String(step.result) : step.tool.startsWith('get_') ? null : found(step.result),
    ok: step.ok,
    ms,
  };
}

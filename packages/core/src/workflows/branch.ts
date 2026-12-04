/**
 * The "Choose a path" step (like n8n's Switch node): looks at a value, such as what an AI
 * step decided ({{steps.s1.category}}) or a form answer, and goes down the first path whose
 * rule matches, or the "otherwise" path. Text is compared without caring about case.
 */
export const BRANCH_OPS = [
  'equals',
  'contains',
  'is_empty',
  'not_empty',
  'more_than',
  'less_than',
] as const;
export type BranchOp = (typeof BRANCH_OPS)[number];

export interface BranchCase {
  op: BranchOp;
  compare?: string | undefined;
  next: string | null;
  label?: string | undefined;
}

function number(text: string): number | null {
  const n = Number(text.replace(/[^0-9.-]/g, ''));
  return text.trim() === '' || Number.isNaN(n) ? null : n;
}

export function caseMatches(value: string, c: Pick<BranchCase, 'op' | 'compare'>): boolean {
  const v = value.trim().toLowerCase();
  const cmp = (c.compare ?? '').trim().toLowerCase();
  switch (c.op) {
    case 'equals':
      return v === cmp;
    case 'contains':
      return cmp !== '' && v.includes(cmp);
    case 'is_empty':
      return v === '';
    case 'not_empty':
      return v !== '';
    case 'more_than':
    case 'less_than': {
      const a = number(v);
      const b = number(cmp);
      if (a === null || b === null) return false;
      return c.op === 'more_than' ? a > b : a < b;
    }
  }
}

/** Which path is taken: the first matching rule, or -1 for "otherwise". */
export function pickCase(value: string, cases: readonly BranchCase[]): number {
  return cases.findIndex((c) => caseMatches(value, c));
}

export function describeCase(c: Pick<BranchCase, 'op' | 'compare'>): string {
  const words: Record<BranchOp, string> = {
    equals: 'is',
    contains: 'contains',
    is_empty: 'is empty',
    not_empty: 'is not empty',
    more_than: 'is more than',
    less_than: 'is less than',
  };
  return c.op === 'is_empty' || c.op === 'not_empty'
    ? words[c.op]
    : `${words[c.op]} "${c.compare ?? ''}"`;
}

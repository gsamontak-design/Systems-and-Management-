import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';

/**
 * The workspace's discount approval rule (like Salesforce approval processes): a quote whose
 * discount is over X % of its subtotal, or whose total is over Y, needs an admin's yes before
 * it can be sent. Kept in workspace_meta; null means that part of the rule is off.
 */
export interface ApprovalRule {
  /** Over this % discount (of the subtotal) needs approval. */
  maxDiscountPercent: number | null;
  /** A total over this (in the quote's own currency) needs approval. */
  maxTotal: number | null;
}

const KEY = 'quote_approval_rule';
const OFF: ApprovalRule = { maxDiscountPercent: null, maxTotal: null };

const ruleSchema = z
  .object({
    maxDiscountPercent: z.number().min(0).max(100).nullable(),
    maxTotal: z.number().min(0).max(1e13).nullable(),
  })
  .strict();

export function getApprovalRule(ctx: Ctx): ApprovalRule {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return row === undefined ? OFF : (JSON.parse(row.value) as ApprovalRule);
}

export function saveApprovalRule(ctx: Ctx, input: unknown): ApprovalRule {
  const v = parseInput(ruleSchema, input, 'approval rule');
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(v));
  return v;
}

/** Why a quote with these totals needs approval, or null when it doesn't. */
export function approvalReason(
  ctx: Ctx,
  totals: { subtotalCents: number; discountCents: number; totalCents: number },
): string | null {
  const rule = getApprovalRule(ctx);
  const percent =
    totals.subtotalCents > 0 ? (totals.discountCents / totals.subtotalCents) * 100 : 0;
  if (rule.maxDiscountPercent !== null && percent > rule.maxDiscountPercent + 1e-9) {
    return `the discount is over ${String(rule.maxDiscountPercent)}%`;
  }
  if (rule.maxTotal !== null && totals.totalCents > Math.round(rule.maxTotal * 100)) {
    return `the total is over ${String(rule.maxTotal)}`;
  }
  return null;
}

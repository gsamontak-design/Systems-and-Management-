import type { Ctx } from './context.js';

/**
 * Open deals nobody has planned anything for: no open task on the deal and no booking ahead
 * with its contact. Shown on the board and as a list, so that no deal is forgotten.
 */
export interface DealWithoutStep {
  dealId: string;
  name: string;
  stageName: string;
  amountCents: number | null;
  currency: string;
  ownerId: string | null;
  ownerName: string | null;
}

export function dealsWithoutNextStep(ctx: Ctx): DealWithoutStep[] {
  return ctx.db
    .prepare(
      `SELECT d.id AS dealId, d.name, s.name AS stageName, d.amount_cents AS amountCents,
         d.currency, d.owner_id AS ownerId, u.name AS ownerName
       FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id LEFT JOIN users u ON u.id = d.owner_id
       WHERE d.archived_at IS NULL AND s.outcome = 'open'
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.deal_id = d.id AND t.status = 'open')
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.contact_id = d.contact_id
           AND b.status = 'confirmed' AND b.starts_at > ?)
       ORDER BY d.created_at, d.id`,
    )
    .all(ctx.now().toISOString()) as DealWithoutStep[];
}

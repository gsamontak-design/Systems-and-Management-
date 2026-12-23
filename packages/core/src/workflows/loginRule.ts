import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { BRANCH_OPS, caseMatches } from './branch.js';

/**
 * "Which account": an app can have more accounts than its first one, and a step can choose
 * between them for each customer, e.g. the Slack of the branch they belong to. A step without
 * a rule uses the first one, as before. With a rule nothing is guessed: when no line fits, or
 * the account is gone, the step stops and says so.
 */
export const MAIN_ACCOUNT = 'main';
const account = z.string().trim().min(1).max(100);

export const loginRule = z
  .object({
    /** What to look at, with {{tags}}, e.g. "{{custom.branch}}". */
    value: z.string().trim().min(1).max(500),
    rules: z
      .array(
        z
          .object({ op: z.enum(BRANCH_OPS), compare: z.string().max(200).optional(), account })
          .strict(),
      )
      .min(1)
      .max(20),
    /** The account when no line fits; left out, the step stops. */
    otherwise: account.optional(),
  })
  .strict()
  .optional();
export type LoginRule = z.output<typeof loginRule>;

/** The connection key of an account: "app:slack", or "app:slack:<id>" for a further one. */
export const accountKey = (app: string, id: string): string =>
  id === MAIN_ACCOUNT ? `app:${app}` : `app:${app}:${id}`;

const exists = (ctx: Ctx, app: string, id: string): boolean =>
  id === MAIN_ACCOUNT ||
  ctx.db.prepare('SELECT 1 FROM app_accounts WHERE id = ? AND app = ?').get(id, app) !== undefined;

/** Why a rule can't be saved, or null. */
export function loginProblem(ctx: Ctx, app: string, rule: LoginRule): string | null {
  const ids = [
    ...(rule?.rules ?? []).map((r) => r.account),
    ...(rule?.otherwise === undefined ? [] : [rule.otherwise]),
  ];
  return ids.every((id) => exists(ctx, app, id))
    ? null
    : 'an account it chooses from is no longer connected. Choose another one';
}

/** The account for this customer. `fill` puts their details into the rule's value. */
export function chooseAccount(
  ctx: Ctx,
  app: string,
  rule: LoginRule,
  fill: (text: string) => string,
): string {
  if (rule === undefined) return MAIN_ACCOUNT;
  const value = fill(rule.value);
  const chosen = rule.rules.find((r) => caseMatches(value, r))?.account ?? rule.otherwise;
  if (chosen === undefined) {
    throw new SamError(
      'VALIDATION',
      `No account is chosen for “${value.slice(0, 100)}”, so nothing was sent`,
    );
  }
  if (!exists(ctx, app, chosen)) {
    throw new SamError(
      'VALIDATION',
      'The account chosen for this person is no longer connected, so nothing was sent',
    );
  }
  return chosen;
}

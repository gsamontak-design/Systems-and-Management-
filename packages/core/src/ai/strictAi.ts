import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { audit } from '../team/audit.js';
import type { User } from '../team/users.js';
import { readMeta, writeMeta } from '../util/meta.js';

/**
 * "Nothing leaves for AI": one switch above the separate ones for web lookup, connected apps, AI
 * apps outside SAM and an engine on another computer. It never touches those, so switching it off
 * brings them back as they were.
 */
const KEY = 'nothing_leaves_for_ai';

export const nothingLeaves = (ctx: Ctx): boolean => readMeta(ctx, KEY) === true;

export function setNothingLeaves(ctx: Ctx, user: User, on: boolean): boolean {
  if (user.role !== 'owner') throw new SamError('FORBIDDEN', 'Only the owner can change this');
  if (nothingLeaves(ctx) !== on) {
    writeMeta(ctx, KEY, on);
    audit(ctx, {
      action: 'ai.nothing_leaves',
      summary: on
        ? 'Switched on “Nothing leaves for AI”'
        : 'Switched off “Nothing leaves for AI”, so outside AI can be used where it is turned on',
    });
  }
  return on;
}

/** Refuses, and writes down, anything that would take a record to an AI outside this computer. */
export function assertMayLeaveForAi(ctx: Ctx, what: string): void {
  if (!nothingLeaves(ctx)) return;
  audit(ctx, { action: 'ai.kept_in', summary: `Refused ${what}: “Nothing leaves for AI” is on` });
  throw new SamError(
    'CONFLICT',
    `“Nothing leaves for AI” is on, so SAM refused ${what}. The owner can change that on the page “What left this Mac”.`,
  );
}

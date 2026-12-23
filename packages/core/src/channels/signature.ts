import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { renderBody } from './templates.js';

/** Each team member's own ending (name, job, phone) for the emails they send to one person. */
export function getSignature(ctx: Ctx, userId: string): string {
  const row = ctx.db.prepare('SELECT email_signature FROM users WHERE id = ?').get(userId) as
    { email_signature: string | null } | undefined;
  return row?.email_signature ?? '';
}

/** Saves it, written like an email (links and **bold** work). Empty turns it off. */
export function saveSignature(ctx: Ctx, userId: string, text: unknown): string {
  const v = parseInput(z.string().trim().max(2000), text, 'signature');
  ctx.db
    .prepare('UPDATE users SET email_signature = ? WHERE id = ?')
    .run(v === '' ? null : v, userId);
  return v;
}

/** The signature as it is added below an email, or nothing when there is none. */
export function signatureParts(
  ctx: Ctx,
  userId: string | undefined,
): { text: string; html: string } {
  const source = userId === undefined ? '' : getSignature(ctx, userId);
  if (source === '') return { text: '', html: '' };
  const body = renderBody(source);
  return { text: `\n\n${body.text}`, html: `\n<div style="margin-top:24px">${body.html}</div>` };
}

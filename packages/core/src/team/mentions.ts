import type { Ctx } from '../crm/context.js';
import { listUsers } from './users.js';

/**
 * @mentions in notes (like HubSpot and Salesforce Chatter): writing "@Kim" or "@Kim Lee"
 * in a note tells that team member, in their notifications, even about contacts they do
 * not own. Only people on the team who can sign in are found, and never the writer.
 */
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function findMentions(ctx: Ctx, text: string): { id: string; name: string }[] {
  if (!text.includes('@')) return [];
  const team = listUsers(ctx).filter((u) => u.disabledAt === null);
  const firsts = new Map<string, number>();
  for (const u of team) {
    const first = (u.name.trim().split(/\s+/)[0] ?? '').toLowerCase();
    firsts.set(first, (firsts.get(first) ?? 0) + 1);
  }
  const found = team.filter((u) => {
    const name = u.name.trim();
    const first = name.split(/\s+/)[0] ?? '';
    // A first name only counts when no one else on the team shares it.
    const forms = firsts.get(first.toLowerCase()) === 1 ? [name, first] : [name];
    return forms.some((f) =>
      new RegExp(`(^|[^\\p{L}\\p{N}@])@${escape(f)}(?![\\p{L}\\p{N}])`, 'iu').test(text),
    );
  });
  return found.filter((u) => u.id !== ctx.actor?.id).map((u) => ({ id: u.id, name: u.name }));
}

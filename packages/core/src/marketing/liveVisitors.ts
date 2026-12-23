import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { isSamError, SamError } from '../errors.js';
import { getRelayConnection, openSealed } from '../relay/relay.js';
import { visitorId } from './websiteVisits.js';

/**
 * Who is on the business's website right now, from the same code and the same yes as page visits
 * (relay/src/track.ts). Read straight from the relay, which keeps it, sealed, for a few minutes;
 * nothing is saved here.
 */
export interface LiveVisitor {
  /** The page they are on. */
  url: string;
  title: string;
  since: string;
  lastSeenAt: string;
  /** Known once they sent one of the business's forms. */
  contactId: string | null;
  name: string | null;
}

const pageSchema = z.object({
  visitor: z.string(),
  url: z.url({ protocol: /^https?$/ }),
  title: z.string(),
});

/** Null until the relay is connected. */
export async function liveVisitors(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveVisitor[] | null> {
  const conn = getRelayConnection(ctx);
  if (conn === null) return null;
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/live`, {
    headers: { Authorization: `Bearer ${conn.pullKey}` },
  }).catch(() => null);
  if (res?.ok !== true) {
    throw new SamError(
      'CONFLICT',
      res?.status === 404
        ? 'Your website relay needs an update before it can show who is on your website'
        : 'The website relay can’t be reached right now',
    );
  }
  const { visitors } = (await res.json()) as {
    visitors: { since: string; at: string; data: string }[];
  };
  const find = ctx.db.prepare(
    `SELECT c.id, coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''),
              c.email) AS name
     FROM identities i JOIN contacts c ON c.id = i.contact_id WHERE i.anonymous_id = ?`,
  );
  return visitors.flatMap((v) => {
    try {
      const page = pageSchema.parse(JSON.parse(openSealed(ctx, JSON.parse(v.data))));
      const who = find.get(visitorId(page.visitor)) as
        { id: string; name: string | null } | undefined;
      return [
        {
          url: page.url,
          title: page.title,
          since: v.since,
          lastSeenAt: v.at,
          contactId: who?.id ?? null,
          name: who?.name ?? null,
        },
      ];
    } catch (error) {
      if (isSamError(error) || error instanceof z.ZodError || error instanceof SyntaxError)
        return [];
      /* v8 ignore next -- anything else is a fault in SAM itself */
      throw error;
    }
  });
}

import { getCompany } from '../crm/companies.js';
import type { Ctx } from '../crm/context.js';
import { companyDomainFromEmail } from '../crm/normalize.js';

/**
 * Which companies looked at the business's own website, without guessing: only visits a visitor
 * agreed to, and only of people who said who they are. SAM never looks at where a connection
 * comes from (its IP address), and keeps none.
 */
const DAY_MS = 86_400_000;

export interface WebsiteCompany {
  /** Null for a company that is only known by its people's email address. */
  id: string | null;
  name: string;
  visits: number;
  lastAt: string;
  pages: { url: string; title: string | null; times: number; lastAt: string }[];
  people: {
    id: string;
    name: string;
    /** How SAM came to know who it was. */
    via: string;
  }[];
}
export interface CompaniesOnWebsite {
  companies: WebsiteCompany[];
  /** Visits of people without a company, or who never said who they are. */
  noCompany: number;
  nameless: number;
}

interface Seen {
  contact_id: string;
  url: string;
  title: string | null;
  at: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  company_id: string | null;
  company: string | null;
}

/** How someone told SAM who they are, from what they did. */
function via(ctx: Ctx, contactId: string): string {
  const did = new Set(
    ctx.db
      .prepare(
        `SELECT DISTINCT type FROM events WHERE contact_id = ?
           AND type IN ('form.submitted', 'booking.created', 'email.clicked')`,
      )
      .pluck()
      .all(contactId) as string[],
  );
  const ways = [
    ...(did.has('form.submitted') ? ['sent a form'] : []),
    ...(did.has('booking.created') ? ['made a booking'] : []),
    ...(did.has('email.clicked') ? ['opened a link in an email'] : []),
  ];
  return ways.length === 0 ? 'told you who they are' : ways.join(', ');
}

export function companiesOnWebsite(
  ctx: Ctx,
  options: { days?: number; companyId?: string } = {},
): CompaniesOnWebsite {
  if (options.companyId !== undefined) getCompany(ctx, options.companyId);
  const days = Math.min(Math.max(Math.trunc(options.days ?? 30), 1), 365);
  const since = new Date(ctx.now().getTime() - days * DAY_MS).toISOString();
  const agreed = `e.type = 'page.viewed' AND e.source = 'tracking' AND e.anonymous_id LIKE 'web:%'
    AND e.occurred_at > ?`;
  const nameless = ctx.db
    .prepare(`SELECT count(*) FROM events e WHERE ${agreed} AND e.contact_id IS NULL`)
    .pluck()
    .get(since) as number;
  // A link to the website in an email SAM sent also says who came, on any page of the website.
  const hosts = ctx.db
    .prepare(
      `SELECT DISTINCT substr(u, 1, instr(substr(u, 9) || '/', '/') + 8) FROM
         (SELECT json_extract(e.properties, '$.url') AS u FROM events e WHERE ${agreed})`,
    )
    .pluck()
    .all(since) as string[];
  const rows = ctx.db
    .prepare(
      `SELECT e.contact_id, json_extract(e.properties, '$.url') AS url,
         json_extract(e.properties, '$.title') AS title, e.occurred_at AS at,
         c.first_name, c.last_name, c.email, c.company_id, co.name AS company
       FROM events e JOIN contacts c ON c.id = e.contact_id
         LEFT JOIN companies co ON co.id = c.company_id
       WHERE e.occurred_at > ? AND e.type IN ('page.viewed', 'email.clicked')
         AND (e.type = 'email.clicked' OR (e.source = 'tracking' AND e.anonymous_id LIKE 'web:%'))
         ${options.companyId === undefined ? '' : 'AND c.company_id = ?'}
       ORDER BY e.occurred_at DESC LIMIT 20000`,
    )
    .all(...[since, options.companyId].filter((x) => x !== undefined)) as Seen[];
  const found = new Map<string, WebsiteCompany>();
  let noCompany = 0;
  for (const r of rows) {
    if (!hosts.some((h) => r.url.startsWith(h) || `${r.url}/` === h)) continue;
    const domain = r.email === null ? null : companyDomainFromEmail(r.email);
    const key = r.company_id ?? domain;
    if (key === null) {
      noCompany += 1;
      continue;
    }
    const url = r.url.replace(/[?#].*$/, '');
    const company = found.get(key) ?? {
      id: r.company_id,
      name: r.company ?? domain ?? '',
      visits: 0,
      lastAt: r.at,
      pages: [],
      people: [],
    };
    found.set(key, company);
    company.visits += 1;
    const page = company.pages.find((p) => p.url === url);
    if (page !== undefined) {
      page.times += 1;
      page.title ??= r.title;
    } else {
      company.pages.push({ url, title: r.title, times: 1, lastAt: r.at });
    }
    if (!company.people.some((p) => p.id === r.contact_id)) {
      const name = [r.first_name, r.last_name].filter((x) => x !== null).join(' ');
      company.people.push({
        id: r.contact_id,
        name: name === '' ? (r.email ?? 'Someone without a name') : name,
        via: via(ctx, r.contact_id),
      });
    }
  }
  return { companies: [...found.values()], noCompany, nameless };
}

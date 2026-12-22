import { findCompanyByDomain, getCompany } from '../crm/companies.js';
import { findContactByEmail } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { correctedEmail } from '../crm/dataQuality.js';
import { companyDomainFromEmail } from '../crm/normalize.js';
import { isSamError } from '../errors.js';
import { tidyName } from '../util/tidyName.js';
import type { DetailRecord } from './suggestionTools.js';
import { proposeDetail } from './suggestions.js';

/**
 * Fixes for records with a mistake or a gap that SAM can work out from the other records.
 * Plain rules, no AI; each waits for a person's yes, one by one or all at once.
 */
interface Fix {
  type: DetailRecord;
  id: string;
  field: string;
  value: string;
  why: string;
}

/** As many as someone can look through; the rest comes the next time. */
const MAX_FIXES = 200;

const all = (ctx: Ctx, sql: string) => ctx.db.prepare(sql).all() as Record<string, string | null>[];

function* fixes(ctx: Ctx): Generator<Fix> {
  for (const c of all(
    ctx,
    `SELECT c.id, c.email, c.first_name, c.last_name, c.company_id, c.owner_id,
       o.owner_id AS companyOwner, o.name AS companyName, u.name AS ownerName
     FROM contacts c LEFT JOIN companies o ON o.id = c.company_id
       LEFT JOIN users u ON u.id = o.owner_id AND u.disabled_at IS NULL
     WHERE c.archived_at IS NULL ORDER BY c.id`,
  )) {
    const id = c.id ?? '';
    const email = c.email ?? null;
    const better = email === null ? null : correctedEmail(email);
    if (better !== null && findContactByEmail(ctx, better) === null) {
      yield {
        type: 'contact',
        id,
        field: 'email',
        value: better,
        why: `The ending of ${email ?? ''} looks mistyped.`,
      };
    }
    for (const [field, name] of [
      ['firstName', c.first_name],
      ['lastName', c.last_name],
    ] as const) {
      const tidy = name == null ? null : tidyName(name);
      if (tidy !== null) {
        yield {
          type: 'contact',
          id,
          field,
          value: tidy,
          why: `“${name ?? ''}” is not written the way names usually are.`,
        };
      }
    }
    const domain = email === null ? null : companyDomainFromEmail(email);
    const company =
      c.company_id === null && domain !== null ? findCompanyByDomain(ctx, domain) : null;
    if (company !== null && company.archivedAt === null) {
      yield {
        type: 'contact',
        id,
        field: 'company',
        value: company.name,
        why: `The email ends in ${domain ?? ''}, which is the website of ${company.name}.`,
      };
    }
    if (c.owner_id === null && c.companyOwner != null && c.ownerName != null) {
      yield {
        type: 'contact',
        id,
        field: 'ownerId',
        value: c.companyOwner,
        why: `${c.ownerName} already looks after their company, ${c.companyName ?? ''}.`,
      };
    }
  }

  // A company without a website, when all its people with a work email share one ending.
  const people = new Map<string, Set<string>>();
  for (const c of all(
    ctx,
    `SELECT c.company_id, c.email FROM contacts c JOIN companies o ON o.id = c.company_id
     WHERE o.domain IS NULL AND o.archived_at IS NULL AND c.archived_at IS NULL AND c.email IS NOT NULL
     ORDER BY c.company_id`,
  )) {
    const domain = companyDomainFromEmail(c.email ?? '');
    if (domain === null || correctedEmail(c.email ?? '') !== null) continue;
    const seen = people.get(c.company_id ?? '') ?? new Set();
    people.set(c.company_id ?? '', seen.add(domain));
  }
  for (const [id, domains] of people) {
    const [domain] = domains;
    if (domains.size !== 1 || domain === undefined) continue;
    if (findCompanyByDomain(ctx, domain) !== null) continue;
    yield {
      type: 'company',
      id,
      field: 'domain',
      value: domain,
      why: `Everyone at ${getCompany(ctx, id).name} with a work email writes from ${domain}.`,
    };
  }

  for (const d of all(
    ctx,
    `SELECT d.id, d.owner_id, d.company_id, d.contact_id, c.owner_id AS contactOwner,
       c.company_id AS contactCompany, o.name AS companyName, u.name AS ownerName,
       (SELECT min(p.id) FROM contacts p WHERE p.company_id = d.company_id AND p.archived_at IS NULL
          HAVING count(*) = 1) AS onlyPerson
     FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       LEFT JOIN contacts c ON c.id = d.contact_id LEFT JOIN companies o ON o.id = c.company_id
       LEFT JOIN users u ON u.id = c.owner_id AND u.disabled_at IS NULL
     WHERE d.archived_at IS NULL AND s.outcome = 'open' ORDER BY d.id`,
  )) {
    const deal = { type: 'deal', id: d.id ?? '' } as const;
    if (d.owner_id === null && d.contactOwner != null && d.ownerName != null) {
      yield {
        ...deal,
        field: 'ownerId',
        value: d.contactOwner,
        why: `${d.ownerName} already looks after the contact of this deal.`,
      };
    }
    if (d.company_id === null && d.contactCompany != null && d.companyName != null) {
      yield {
        ...deal,
        field: 'company',
        value: d.companyName,
        why: 'The contact of this deal works there.',
      };
    }
    if (d.contact_id === null && d.onlyPerson != null) {
      yield {
        ...deal,
        field: 'contactId',
        value: d.onlyPerson,
        why: 'This is the only contact at the company of this deal.',
      };
    }
  }
}

/** Looks through the records and puts the fixes it finds in the waiting list. */
export function findFixes(ctx: Ctx): { found: number; more: boolean } {
  // shortcut: reads every record; page through them if a workspace with 100,000s gets slow.
  return ctx.db.transaction(() => {
    let found = 0;
    // Read first: what is proposed below is written while the list would still be read.
    for (const { why, ...fix } of [...fixes(ctx)]) {
      if (found >= MAX_FIXES) return { found, more: true };
      try {
        if (proposeDetail(ctx, fix, { origin: 'quality', sentence: why }) !== null) found++;
      } catch (error) {
        if (!isSamError(error)) throw error;
      }
    }
    return { found, more: false };
  })();
}

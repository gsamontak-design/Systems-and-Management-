import { z } from 'zod';
import { replaceOtherEmail } from '../crm/contactEmails.js';
import {
  allEmails,
  getContact,
  otherEmails,
  updateContact,
  type Contact,
} from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { normalizeEmail } from '../crm/normalize.js';
import { segmentMembers } from '../crm/segments.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { records, systemDns, type Dns } from '../util/dns.js';
import { fixLocalPart } from '../util/fixLocalPart.js';
import { suggestDomain } from '../util/suggestDomain.js';

/**
 * Finds addresses that will not work before anything is sent to them. SAM only looks at how
 * the address is written and asks DNS whether its domain takes email; it never writes to
 * anyone to find out, so a mailbox that doesn't exist at a good domain can't be spotted.
 */
export interface AddressProblem {
  kind: 'format' | 'typo' | 'no_mail' | 'shared';
  says: string;
  /** The address it was probably meant to be. */
  suggestion: string | null;
}

const KNOWN_DOMAINS = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.uk',
  'hotmail.com',
  'hotmail.co.uk',
  'outlook.com',
  'live.com',
  'live.co.uk',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'gmx.de',
  'mail.com',
  'comcast.net',
  'verizon.net',
  'btinternet.com',
  'rediffmail.com',
];
/** Long enough that one wrong letter is a slip, not another company's name. */
const TYPO_DOMAINS = KNOWN_DOMAINS.filter((d) => d.indexOf('.') >= 5);

const SHARED = new Set([
  'abuse',
  'admin',
  'billing',
  'contact',
  'enquiries',
  'hello',
  'help',
  'hr',
  'info',
  'jobs',
  'marketing',
  'no-reply',
  'noreply',
  'office',
  'postmaster',
  'sales',
  'support',
  'team',
  'webmaster',
]);

/** What is wrong with how an address is written, or null. No internet needed. */
export function addressMistake(raw: string): AddressProblem | null {
  const address = raw.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  const local = address.slice(0, Math.max(0, at));
  const domain = address.slice(at + 1);
  const fixedLocal = fixLocalPart(local);
  const fixedDomain = suggestDomain(domain, TYPO_DOMAINS);
  const better = normalizeEmail(`${fixedLocal ?? local}@${fixedDomain ?? domain}`);
  if (normalizeEmail(address) === null || fixedLocal !== null) {
    return {
      kind: 'format',
      says: 'This is not written like an email address',
      suggestion: better === address ? null : better,
    };
  }
  if (fixedDomain !== null) {
    return {
      kind: 'typo',
      says: `“${domain}” looks like a slip for “${fixedDomain}”`,
      suggestion: better,
    };
  }
  return null;
}

/** Whether a domain takes email: yes, no, or null when DNS didn't answer. */
async function takesEmail(dns: Dns, domain: string): Promise<boolean | null> {
  const mx = await records(dns.resolveMx(domain));
  if (mx === null) return null;
  // One empty name means "we take no email" (RFC 7505).
  if (mx.length > 0) return mx.some((r) => r.exchange !== '' && r.exchange !== '.');
  // Without mail servers named, email goes to the domain's own address.
  for (const lookup of [dns.resolve4(domain), dns.resolve6(domain)].map(records)) {
    const found = await lookup;
    if (found === null) return null;
    if (found.length > 0) return true;
  }
  return false;
}

/** Remembers each domain's answer, so a list of colleagues asks once. */
function domainAsker(dns: Dns): (address: string) => Promise<boolean | null> {
  const asked = new Map<string, Promise<boolean | null>>();
  return (address) => {
    const domain = address.slice(address.lastIndexOf('@') + 1);
    if (KNOWN_DOMAINS.includes(domain)) return Promise.resolve(true);
    const answer = asked.get(domain) ?? takesEmail(dns, domain);
    asked.set(domain, answer);
    return answer;
  };
}

async function check(
  address: string,
  takes: (address: string) => Promise<boolean | null>,
): Promise<{ problem: AddressProblem | null; asked: boolean }> {
  const written = addressMistake(address);
  if (written?.kind === 'format') return { problem: written, asked: true };
  const answer = await takes(address);
  // A domain one letter from a big one can be real; then it is only worth a look.
  if (answer === false) {
    return {
      problem: {
        kind: 'no_mail',
        says: `“${address.slice(address.lastIndexOf('@') + 1)}” can't receive email`,
        suggestion: written?.suggestion ?? null,
      },
      asked: true,
    };
  }
  if (written !== null) return { problem: written, asked: answer !== null };
  if (SHARED.has(address.slice(0, address.lastIndexOf('@')))) {
    return {
      problem: {
        kind: 'shared',
        says: 'A shared inbox, not one person. It works, but marketing here gets more complaints',
        suggestion: null,
      },
      asked: answer !== null,
    };
  }
  return { problem: null, asked: answer !== null };
}

/** Checks one address, for example while adding it. */
export async function checkAddress(
  address: string,
  dns: Dns = systemDns(),
): Promise<{ problem: AddressProblem | null; asked: boolean }> {
  return check(address.trim().toLowerCase(), domainAsker(dns));
}

export interface FoundProblem extends AddressProblem {
  contactId: string;
  name: string;
  address: string;
}

export const MAX_CHECKED = 5000;
const AT_ONCE = 20;

const listInput = z.object({ segmentId: z.string().min(1).optional() }).strict();

function people(ctx: Ctx, segmentId: string | undefined): Contact[] {
  if (segmentId !== undefined) {
    const found: Contact[] = [];
    let after: string | undefined;
    do {
      const page = segmentMembers(ctx, segmentId, {
        limit: 500,
        ...(after === undefined ? {} : { after }),
      });
      found.push(...page.items);
      after = page.nextCursor ?? undefined;
    } while (after !== undefined && found.length < MAX_CHECKED);
    return found.slice(0, MAX_CHECKED);
  }
  return (
    ctx.db
      .prepare('SELECT id FROM contacts WHERE archived_at IS NULL ORDER BY id LIMIT ?')
      .all(MAX_CHECKED) as { id: string }[]
  ).map((r) => getContact(ctx, r.id));
}

/** Checks every address of everyone, or of the people in a list. */
export async function checkAddresses(
  ctx: Ctx,
  input: unknown = {},
  dns: Dns = systemDns(),
): Promise<{ checked: number; unanswered: number; problems: FoundProblem[] }> {
  const v = parseInput(listInput, input, 'address check');
  const all = people(ctx, v.segmentId).flatMap((c) =>
    allEmails(ctx, c).map((address) => ({ c, address })),
  );
  const takes = domainAsker(dns);
  const problems: FoundProblem[] = [];
  let unanswered = 0;
  for (let i = 0; i < all.length; i += AT_ONCE) {
    const batch = all.slice(i, i + AT_ONCE);
    const results = await Promise.all(batch.map(({ address }) => check(address, takes)));
    results.forEach(({ problem, asked }, j) => {
      const person = batch[j];
      if (!asked) unanswered += 1;
      if (problem === null || person === undefined) return;
      const { c, address } = person;
      const name = [c.firstName, c.lastName].filter((x) => x !== null).join(' ');
      problems.push({ ...problem, contactId: c.id, name: name === '' ? address : name, address });
    });
  }
  const order = ['no_mail', 'format', 'typo', 'shared'];
  problems.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return { checked: all.length, unanswered, problems };
}

const fixInput = z
  .object({ contactId: z.string().min(1), from: z.string(), to: z.string() })
  .strict();

/** Replaces a wrong address with the right one, wherever the person has it. */
export function correctAddress(ctx: Ctx, input: unknown): Contact {
  const v = parseInput(fixInput, input, 'correction');
  const to = normalizeEmail(v.to);
  if (to === null) throw new SamError('VALIDATION', 'That is not a full email address');
  const contact = getContact(ctx, v.contactId);
  if (allEmails(ctx, contact).includes(to)) {
    throw new SamError('CONFLICT', 'They already have that address. Remove the wrong one instead.');
  }
  if (contact.email === v.from) return updateContact(ctx, contact.id, { email: to });
  const other = otherEmails(ctx, contact.id).find((o) => o.address === v.from);
  if (other === undefined)
    throw new SamError('CONFLICT', 'That address has changed since. Check again.');
  replaceOtherEmail(ctx, contact.id, other, to);
  return getContact(ctx, contact.id);
}

import { timestamp, type Ctx } from '../crm/context.js';
import { companyDomainFromEmail, normalizeEmail } from '../crm/normalize.js';
import { accountsIn } from '../ai/private.js';
import { recordEvent } from '../events/events.js';
import { plainAccount } from '../revenue/payShield.js';
import { listUsers } from '../team/users.js';
import { namesFound } from '../util/namesFound.js';
import { withinTypos } from '../util/typos.js';
import { ownAddresses } from './mailboxes.js';

/**
 * Email that tries to look like somebody the business knows. Plain rules, no AI: an address
 * one letter away from a known one, a known name on a strange address, or bank details that
 * are not the known ones. One sentence says what is wrong; a person decides.
 */
export interface SuspectMail {
  from: string;
  /** The name shown beside the address. */
  name?: string | null;
  /** Where an answer would go, when that is another address. */
  answerTo?: string | null;
  subject: string;
  text: string;
}

const MONEY =
  /\b(invoice|payment|pay|paid|bank|account (details|number)|iban|sort code|routing|transfer|wire|remittance|gift cards?|deposit|refund|payroll|funds|overdue|outstanding balance|facture|rechnung|überweisung|virement|factura|pago)\b/i;
const URGENT =
  /\b(urgent(ly)?|immediately|right away|asap|as soon as possible|today|within (the )?(hour|24 hours)|before (noon|close|end of day|[0-9])|by (noon|end of day|close of business)|final (notice|reminder)|straight away|dringend|sofort|urgente?|avoid (suspension|cancellation|a late fee))\b/i;
const CHANGED =
  /\b(new|updated?|changed?|different|switched|moved to a) (our |the |my )?(bank|banking|account|payment|remittance|iban|direct deposit|payroll)\b|\b(bank|banking|account|payment|remittance|direct deposit) (details|information|instructions|account)?\s*(have|has|are|is|were|was)? ?(being |been |now )?(changed|updated|new|different)\b|\bno longer (use|using|accept)\b.{0,40}\b(account|bank)\b/i;
const SECRET =
  /\b(gift cards?|keep this (between us|confidential|quiet)|don'?t (call|tell|phone)|can'?t (talk|take calls?)|in a meeting)\b/i;

/** How a domain looks at a glance: "rn" reads as "m", "0" as "o". */
const glance = (s: string) =>
  s
    .toLowerCase()
    .replace(/rn/g, 'm')
    .replace(/vv/g, 'w')
    .replace(/cl/g, 'd')
    .replace(/0/g, 'o')
    .replace(/[1i|]/g, 'l')
    .replace(/5/g, 's')
    .replace(/-/g, '');
/** The part people read: "acme" of "mail.acme.co.uk". */
const label = (domain: string) => {
  const parts = domain.split('.');
  const end = parts.length > 2 && /^(co|com|org|net|ac|gov)$/.test(parts.at(-2) ?? '') ? -3 : -2;
  return parts.at(end) ?? domain;
};
const inside = (domain: string, known: string) => domain === known || domain.endsWith(`.${known}`);

/** The known domain this one pretends to be, or null. */
export function looksLike(
  domain: string,
  known: readonly string[],
  aboutMoney: boolean,
): string | null {
  if (known.some((k) => inside(domain, k))) return null;
  const mine = label(domain);
  for (const k of known) {
    const theirs = label(k);
    if (theirs.length < 4) continue;
    // The same name with another ending, or with a word added, is often honest without money.
    if (mine === theirs) {
      if (aboutMoney) return k;
      continue;
    }
    if (glance(mine) === glance(theirs)) return k;
    if (withinTypos(mine, theirs, 1) && (theirs.length >= 7 || aboutMoney)) return k;
    if (aboutMoney && theirs.length >= 5 && mine.split('-').join('').includes(theirs)) return k;
  }
  return null;
}

interface Known {
  /** Domains of suppliers, companies and the business itself. */
  domains: string[];
  /** Names a fraudster borrows, with the addresses that are really theirs. */
  people: { name: string; addresses: string[]; what: string }[];
}

function knownTo(ctx: Ctx): Known {
  const own = [...ownAddresses(ctx)];
  const suppliers = ctx.db
    .prepare('SELECT name, lower(email) AS email, website FROM suppliers')
    .all() as { name: string; email: string | null; website: string | null }[];
  const domains = ctx.db
    .prepare('SELECT lower(domain) FROM companies WHERE domain IS NOT NULL')
    .pluck()
    .all() as string[];
  for (const s of suppliers) {
    if (s.website !== null) domains.push(new URL(s.website).hostname.replace(/^www\./, ''));
  }
  for (const a of [...own, ...suppliers.flatMap((s) => s.email ?? [])]) {
    const d = companyDomainFromEmail(a);
    if (d !== null) domains.push(d);
  }
  return {
    domains: [...new Set(domains)],
    people: [
      ...listUsers(ctx)
        .filter((u) => u.name.includes(' '))
        .map((u) => ({ name: u.name, addresses: own, what: 'of your team' })),
      ...suppliers.map((s) => ({
        name: s.name,
        addresses: s.email === null ? [] : [s.email],
        what: 'your supplier',
      })),
    ],
  };
}

/** The accounts SAM pays a sender into, when the sender is a supplier. */
function accountsOfSender(ctx: Ctx, from: string): { name: string; accounts: string[] } | null {
  const domain = companyDomainFromEmail(from);
  const s = ctx.db
    .prepare(
      `SELECT id, name FROM suppliers WHERE lower(email) = @from
         OR (@domain IS NOT NULL AND lower(email) LIKE '%@' || @domain) LIMIT 1`,
    )
    .get({ from, domain }) as { id: string; name: string } | undefined;
  if (s === undefined) return null;
  const accounts = ctx.db
    .prepare("SELECT account FROM payee_accounts WHERE who = ? AND state = 'trusted'")
    .pluck()
    .all(s.id) as string[];
  return { name: s.name, accounts };
}

/** What is wrong with an email, in one sentence; null when nothing is. */
export function judgeMail(ctx: Ctx, mail: SuspectMail): string | null {
  const from = normalizeEmail(mail.from);
  if (from === null || ownAddresses(ctx).has(from)) return null;
  const words = `${mail.subject}\n${mail.text}`;
  const aboutMoney = MONEY.test(words);
  const known = knownTo(ctx);
  const domain = from.slice(from.lastIndexOf('@') + 1);
  const twin = looksLike(domain, known.domains, aboutMoney);
  if (twin !== null) {
    return `This came from ${domain}, which looks like ${twin} but is not${aboutMoney ? ', and it is about money' : ''}.`;
  }
  const supplier = accountsOfSender(ctx, from);
  const accounts = accountsIn(words).map(plainAccount);
  if (supplier !== null && supplier.accounts.length > 0) {
    const strange = accounts.find((a) => !supplier.accounts.includes(a));
    if (strange !== undefined) {
      return `It gives another bank account than the one you pay ${supplier.name} on. Call them on the number you already have before you pay.`;
    }
  }
  if (CHANGED.test(words) && (aboutMoney || accounts.length > 0)) {
    return 'It says that bank details changed. Call the person on a number you already have before you pay.';
  }
  const claimed = known.people.find(
    (p) =>
      !p.addresses.includes(from) &&
      !p.addresses.some((a) => companyDomainFromEmail(a) === domain) &&
      namesFound(mail.name ?? '', [p.name]).length > 0,
  );
  if (claimed !== undefined && (aboutMoney || SECRET.test(words))) {
    return `It is signed ${claimed.name}, ${claimed.what}, but the address ${from} is not theirs.`;
  }
  const answer = mail.answerTo == null ? null : normalizeEmail(mail.answerTo);
  if (answer !== null && aboutMoney && URGENT.test(words)) {
    const to = answer.slice(answer.lastIndexOf('@') + 1);
    if (to !== domain && !known.domains.some((k) => inside(to, k))) {
      return `It came from ${domain}, but an answer would go to ${answer}.`;
    }
  }
  if (URGENT.test(words) && SECRET.test(words) && aboutMoney) {
    return 'It asks for money in a hurry and wants you not to check with anyone.';
  }
  return null;
}

export interface MailWarning {
  id: string;
  from: string;
  subject: string;
  why: string;
  at: string;
  /** What a person said about it; null while nobody has looked. */
  verdict: 'fraud' | 'fine' | null;
  decidedBy: string | null;
}

const SELECT = `SELECT id, sender AS "from", subject, why, at, verdict, decided_by AS decidedBy
  FROM mail_warnings`;

/** Checks one email as it comes in. What is suspicious is kept once, and the team is told. */
export function warnAboutMail(ctx: Ctx, mail: SuspectMail, key: string, contactId?: string): void {
  const fine = ctx.db
    .prepare("SELECT 1 FROM mail_warnings WHERE sender = ? AND verdict = 'fine'")
    .get(mail.from.toLowerCase());
  if (fine !== undefined) return;
  const why = judgeMail(ctx, mail);
  if (why === null) return;
  const id = ctx.newId();
  ctx.db.transaction(() => {
    const added = ctx.db
      .prepare(
        `INSERT INTO mail_warnings (id, mail_key, sender, subject, why, at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (mail_key) DO NOTHING`,
      )
      .run(id, key, mail.from.toLowerCase(), mail.subject.slice(0, 300), why, timestamp(ctx));
    if (added.changes === 0) return;
    recordEvent(ctx, {
      type: 'mail.suspicious',
      ...(contactId === undefined ? { anonymousId: `mail:${id}` } : { contactId }),
      source: 'system',
      properties: { from: mail.from, why },
    });
  })();
}

export const listMailWarnings = (ctx: Ctx): MailWarning[] =>
  ctx.db
    .prepare(`${SELECT} ORDER BY verdict IS NOT NULL, at DESC, id LIMIT 200`)
    .all() as MailWarning[];

/** A person looked. "Fine" also means: no more warnings about this address. */
export function decideMailWarning(
  ctx: Ctx,
  by: string,
  id: string,
  verdict: 'fraud' | 'fine',
): MailWarning {
  ctx.db
    .prepare('UPDATE mail_warnings SET verdict = ?, decided_by = ? WHERE id = ?')
    .run(verdict, by, id);
  return ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id) as MailWarning;
}

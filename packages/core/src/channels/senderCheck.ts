import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { companyDomainFromEmail, normalizeDomain } from '../crm/normalize.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { records, systemDns, type Dns } from '../util/dns.js';
import { recordTags } from '../util/recordTags.js';

/**
 * Looks up whether other mail servers can tell that email from the business's address is
 * really theirs: SPF (who may send), DKIM (a signature) and DMARC (what to do with fakes).
 * Mail that fails these often lands in spam. Only public DNS records are read.
 */
export interface SenderFinding {
  key: 'spf' | 'dkim' | 'dmarc';
  title: string;
  /** "unsure" when SAM can't tell, which is not the same as wrong. */
  state: 'good' | 'fix' | 'unsure';
  says: string;
  next: string | null;
  /** A record to add at the domain provider, when there is one to suggest. */
  add: { name: string; value: string } | null;
  /** The record that was found. */
  found: string | null;
}

export interface SenderCheck {
  email: string;
  domain: string;
  /** Set when the address belongs to a mail service, which looks after all of this itself. */
  sharedDomain: boolean;
  findings: SenderFinding[];
}

/** The part of SPF that lets each mail service send, by the mail servers a mailbox uses. */
const SPF_FOR: { service: string; host: RegExp; include: string }[] = [
  { service: 'Google', host: /(^|\.)gmail\.com$|google/, include: '_spf.google.com' },
  { service: 'Microsoft 365', host: /office365|outlook/, include: 'spf.protection.outlook.com' },
  { service: 'iCloud', host: /icloud|mail\.me\.com$/, include: 'icloud.com' },
  { service: 'Zoho', host: /zoho/, include: 'zohomail.com' },
];

/** Names mail services commonly give their DKIM key. */
const SELECTORS = [
  'google',
  'selector1',
  'selector2',
  'default',
  'dkim',
  'mail',
  'email',
  'smtp',
  'k1',
  'k2',
  'k3',
  's1',
  's2',
  'sig1',
  'zoho',
  'zmail',
  'fm1',
  'fm2',
  'fm3',
  'protonmail',
  'mxvault',
  'x',
];

const WHERE = 'where you manage your domain name (the company you bought it from)';
const NO_ANSWER = 'SAM could not look this up just now.';
const RETRY = 'Check your internet connection and try again.';

type Partial = Omit<SenderFinding, 'key' | 'title'>;
const finding = (
  state: SenderFinding['state'],
  says: string,
  next: string | null = null,
  more: { add?: SenderFinding['add']; found?: string } = {},
): Partial => ({ state, says, next, add: more.add ?? null, found: more.found ?? null });

async function txt(dns: Dns, name: string): Promise<string[] | null> {
  // Long records come in pieces that belong together.
  return (await records(dns.resolveTxt(name)))?.map((pieces) => pieces.join('').trim()) ?? null;
}

async function checkSpf(dns: Dns, domain: string, server: string): Promise<Partial> {
  const all = await txt(dns, domain);
  if (all === null) return finding('unsure', NO_ANSWER, RETRY);
  const spf = all.filter((r) => /^v=spf1(\s|$)/i.test(r));
  const service = SPF_FOR.find((s) => s.host.test(server));
  const [record] = spf;
  if (record === undefined) {
    return finding(
      'fix',
      `There is no list of who may send email for ${domain}, so anyone could pretend to be you.`,
      service === undefined
        ? `Ask your email provider for their "SPF record" and add it ${WHERE}.`
        : `Add this TXT record ${WHERE}. If another service also sends email for you, it must be named in the same record.`,
      service === undefined
        ? {}
        : { add: { name: domain, value: `v=spf1 include:${service.include} ~all` } },
    );
  }
  if (spf.length > 1) {
    return finding(
      'fix',
      `There are ${String(spf.length)} lists of who may send. Only one is allowed, so mail servers ignore them all.`,
      `Join them into one record and delete the others, ${WHERE}.`,
      { found: spf.join('\n') },
    );
  }
  const parts = record.toLowerCase().split(/\s+/);
  if (parts.includes('+all') || parts.includes('all')) {
    return finding(
      'fix',
      'The list lets everyone in the world send as you, which is the same as no list.',
      'Change the end of the record from "+all" to "~all".',
      { found: record },
    );
  }
  if (service !== undefined && !parts.some((p) => p.endsWith(`include:${service.include}`))) {
    // It can still be let in through another name in the record, so this is not called wrong.
    return finding(
      'unsure',
      `There is a list of who may send, but ${service.service}, which sends your email, is not named in it directly.`,
      `If your emails land in spam, add "include:${service.include}" to the record, before its last part.`,
      { found: record },
    );
  }
  return finding('good', 'There is one list of who may send email for you.', null, {
    found: record,
  });
}

async function checkDkim(dns: Dns, domain: string, typed: string | undefined): Promise<Partial> {
  const names = typed === undefined ? SELECTORS : [typed];
  const answers = await Promise.all(
    names.map(async (s) => ({ s, found: await txt(dns, `${s}._domainkey.${domain}`) })),
  );
  const keys = answers.flatMap(({ s, found }) =>
    (found ?? []).flatMap((r) => {
      const tags = recordTags(r);
      const key = tags.get('p');
      return key === undefined ? [] : [{ s, key, record: r }];
    }),
  );
  const live = keys.find((k) => k.key !== '');
  if (live !== undefined) {
    return finding('good', `Your emails can be signed (the key is called "${live.s}").`, null, {
      found: live.record,
    });
  }
  const [off] = keys;
  if (off !== undefined) {
    return finding(
      'fix',
      `The key called "${off.s}" has been switched off.`,
      'Turn on DKIM again in your email provider’s settings, and add the record it gives you.',
      { found: off.record },
    );
  }
  if (answers.every((a) => a.found === null)) return finding('unsure', NO_ANSWER, RETRY);
  return finding(
    'unsure',
    typed === undefined
      ? 'SAM did not find a key under the usual names. That does not mean it is missing: every provider picks its own name.'
      : `There is no key called "${typed}" at ${domain}.`,
    'Look for "DKIM" in your email provider’s settings. It shows whether it is on, and the key’s name (the "selector"), which you can type below to check.',
  );
}

async function checkDmarc(dns: Dns, domain: string, email: string): Promise<Partial> {
  // A policy on the main domain also covers names below it.
  const labels = domain.split('.');
  let found: string[] = [];
  let at = domain;
  for (let i = 0; i <= labels.length - 2 && found.length === 0; i += 1) {
    at = labels.slice(i).join('.');
    const all = await txt(dns, `_dmarc.${at}`);
    if (all === null) return finding('unsure', NO_ANSWER, RETRY);
    found = all.filter((r) => /^v=dmarc1\s*(;|$)/i.test(r));
  }
  const [record] = found;
  if (record === undefined) {
    return finding(
      'fix',
      'Nothing tells other mail servers what to do with email that pretends to be from you. Gmail and Yahoo ask for this from anyone who sends to many people.',
      `Add this TXT record ${WHERE}. It only asks for reports, so it cannot stop your own email.`,
      { add: { name: `_dmarc.${domain}`, value: `v=DMARC1; p=none; rua=mailto:${email}` } },
    );
  }
  if (found.length > 1) {
    return finding(
      'fix',
      'There is more than one policy, so mail servers ignore them all.',
      `Keep one of them and delete the others, ${WHERE}.`,
      { found: found.join('\n') },
    );
  }
  const policy = recordTags(record).get('p')?.toLowerCase();
  if (policy === 'none') {
    return finding(
      'good',
      'There is a policy. It only watches: fakes are reported, not stopped.',
      'When SPF and DKIM have both been right for a few weeks, you can change "p=none" to "p=quarantine", which sends fakes to spam.',
      { found: record },
    );
  }
  if (policy === 'quarantine' || policy === 'reject') {
    return finding(
      'good',
      `There is a policy, and fakes are ${policy === 'reject' ? 'refused' : 'sent to spam'}.`,
      null,
      { found: record },
    );
  }
  return finding(
    'fix',
    'There is a policy, but the part that says what to do with fakes is missing or misspelled.',
    'Add "p=none;" right after "v=DMARC1;" in the record.',
    { found: record },
  );
}

const inputSchema = z
  .object({
    /** The name of the DKIM key, when the person knows it. */
    selector: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/, 'is only letters, numbers, dots and dashes')
      .optional(),
  })
  .strict();

export async function checkSender(
  ctx: Ctx,
  input: unknown,
  /** The outgoing mail server, if a mailbox is connected: it says which service sends. */
  server = '',
  dns: Dns = systemDns(),
): Promise<SenderCheck> {
  const v = parseInput(inputSchema, input, 'key name');
  const email = getSettings(ctx)?.fromEmail.toLowerCase();
  if (email === undefined) {
    throw new SamError('VALIDATION', 'Add the address your emails come from in Settings first');
  }
  const typed = email.slice(email.lastIndexOf('@') + 1);
  const domain = normalizeDomain(typed) ?? typed;
  if (companyDomainFromEmail(email) === null) {
    return { email, domain, sharedDomain: true, findings: [] };
  }
  const [spf, dkim, dmarc] = await Promise.all([
    checkSpf(dns, domain, server),
    checkDkim(dns, domain, v.selector),
    checkDmarc(dns, domain, email),
  ]);
  return {
    email,
    domain,
    sharedDomain: false,
    findings: [
      { key: 'spf', title: 'Who may send for you (SPF)', ...spf },
      { key: 'dkim', title: 'Your signature on each email (DKIM)', ...dkim },
      { key: 'dmarc', title: 'What happens to fakes (DMARC)', ...dmarc },
    ],
  };
}

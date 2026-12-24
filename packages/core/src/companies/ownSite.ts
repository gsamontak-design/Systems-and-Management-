import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { isSamError, SamError } from '../errors.js';
import { pageFacts } from '../marketing/pageFacts.js';
import {
  askRobots,
  bareHost,
  openPolitely,
  pauseFor,
  siteAddress,
  type SiteCheckDeps,
} from '../marketing/siteCheck.js';
import { decodeEntities } from '../workflows/pageText.js';

/**
 * What a company says about itself on its own website: the home page and at most two pages such
 * as "Contact" and "Imprint". Polite (robots.txt, a pause between pages) and only about the
 * company: no names, no one person's email address or number.
 */
export const COMPANY_AGENT = 'SAM-Company-Look';
const MAX_BYTES = 1024 * 1024;
const MAX_TEXT = 20_000;

/** Mailboxes that belong to a business and not to one person, in a few languages. */
const GENERAL = new Set(
  `info hello hi contact contacts contactus sales office enquiries enquiry inquiries inquiry mail
   email team support help service customerservice admin reception bookings booking reservations
   orders shop studio marketing press kontakt buero post zentrale verkauf anfrage contacto ventas
   hola accueil bonjour commercial contatti vendite contato vendas geral kontor`.split(/\s+/),
);
const EMAIL = /[a-z0-9._%+-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

/** Whether an email address is a business's general one, such as info@ or sales@. */
export const isGeneralAddress = (email: string): boolean =>
  GENERAL.has(email.slice(0, email.indexOf('@')).toLowerCase().replace(/[._-]/g, ''));

/** A text without email addresses and numbers to ring: those could be one person's. */
export const withoutPeople = (text: string): string =>
  text
    .replace(EMAIL, '')
    .replace(/(?:\+|\(?\b0)\d[\d\s().-]{6,}\d/g, '')
    .replace(/[ \t]+/g, ' ');

export interface SiteFacts {
  name?: string;
  phone?: string;
  email?: string;
  address?: string;
  postcode?: string;
  region?: string;
  country?: string;
}
export interface CompanySite {
  /** The address people end up at. */
  url: string;
  facts: SiteFacts;
  /** What was read, with contact details of people taken out. */
  pages: { url: string; title: string; text: string }[];
}

type Json = Record<string, unknown>;
const word = (v: unknown, max = 200) => {
  const text = typeof v === 'string' ? decodeEntities(v).replace(/\s+/g, ' ').trim() : '';
  return text === '' ? undefined : text.slice(0, max);
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : [v]);

const NOT_A_COMPANY = /^(Person|Place|PostalAddress|ContactPoint|Event|JobPosting|Product|Offer)$/;

/** The company described in a page's schema.org data, if any. Looks only where it describes itself. */
function organizations(page: string): Json[] {
  const found: Json[] = [];
  const look = (value: unknown, depth: number) => {
    for (const v of list(value).slice(0, 50)) {
      if (typeof v !== 'object' || v === null || depth > 4) continue;
      const o = v as Json;
      const types = list(o['@type']).filter((t) => typeof t === 'string');
      const said = ['legalName', 'address', 'telephone', 'email'].some((k) => o[k] !== undefined);
      if (types.length > 0 && said && !types.some((t) => NOT_A_COMPANY.test(t))) found.push(o);
      look(o['@graph'], depth + 1);
      look(o.publisher, depth + 1);
    }
  };
  for (const [, json] of page.matchAll(
    /<script\b[^<>]*application\/ld\+json[^<>]*>([\s\S]*?)(?:<\/script|$)/gi,
  )) {
    try {
      look(JSON.parse(json ?? ''), 0);
    } catch {
      // Broken data says nothing.
    }
  }
  return found;
}

const countries = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
/** "GB" becomes "United Kingdom"; a name stays as it is. */
export function countryText(raw: string | undefined): string | undefined {
  if (raw === undefined || !/^[A-Z]{2}$/.test(raw)) return raw;
  return countries.of(raw) ?? raw;
}

function fromData(o: Json, own: (email: unknown) => string | undefined): SiteFacts {
  const [address] = list(o.address);
  const at = (typeof address === 'object' && address !== null ? address : {}) as Json;
  const [land] = list(at.addressCountry);
  const country = word(typeof land === 'object' && land !== null ? (land as Json).name : land);
  const postcode = word(at.postalCode, 20);
  const region = word(at.addressRegion, 100);
  const line = [word(at.streetAddress), word(at.addressLocality, 100)].filter((x) => x);
  const phone = normalizePhone(word(list(o.telephone)[0]) ?? '');
  return keep({
    name: word(o.legalName),
    phone: phone ?? undefined,
    email: list(o.email).map(own).find(Boolean),
    address: typeof address === 'string' ? word(address, 300) : word(line.join(', '), 300),
    postcode,
    region,
    country: countryText(country)?.slice(0, 100),
  });
}

type Loose = { [K in keyof SiteFacts]: string | undefined };
const keep = (f: Loose): SiteFacts =>
  Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined));

const TELLS_MORE =
  /contact|kontakt|contatt|contacto|contato|impressum|imprint|legal|mentions|about|ueber-uns|uber-uns|quienes|chi-siamo/i;

/** Opens a company's own website and takes out what it says about the company. */
export async function readCompanySite(
  address: string,
  deps: SiteCheckDeps = {},
): Promise<CompanySite> {
  const start = siteAddress(address);
  const { allowed, pause } = await askRobots(start, deps, COMPANY_AGENT);
  const same = (u: URL) => bareHost(u) === bareHost(start);
  const wait = deps.wait ?? pauseFor;
  const open = async (url: URL) => {
    const page = await openPolitely(
      url,
      MAX_BYTES,
      deps,
      (u) => same(u) && allowed(u),
      COMPANY_AGENT,
    );
    return page?.status === 200 && /html/i.test(page.type) ? page : null;
  };
  let home;
  try {
    home = await open(start);
  } catch (error) {
    if (isSamError(error)) throw error;
    throw new SamError('CONFLICT', `${start.hostname} could not be reached`, { cause: error });
  }
  if (home === null) {
    throw new SamError('CONFLICT', `${start.hostname} did not show a page SAM may read`);
  }
  const read = [home];
  const first = pageFacts(home.body);
  const more = new Map<string, URL>();
  for (const link of first.links) {
    if (!URL.canParse(link, home.url.href)) continue;
    const url = new URL(link, home.url.href);
    url.hash = '';
    if (!/^https?:$/.test(url.protocol) || !same(url) || url.href === home.url.href) continue;
    if (TELLS_MORE.test(url.pathname) && allowed(url)) more.set(url.href, url);
  }
  // What says who they are comes before what says more about them.
  const rank = (u: URL) => (/contact|kontakt|contat|impr|legal|mention/i.test(u.pathname) ? 0 : 1);
  for (const url of [...more.values()].sort((a, b) => rank(a) - rank(b)).slice(0, 2)) {
    await wait(pause);
    // One page that does not open takes nothing away from the others.
    const page = await open(url).catch(() => null);
    if (page !== null) read.push(page);
  }

  const domain = bareHost(home.url);
  const own = (email: unknown) => {
    const clean = typeof email === 'string' ? normalizeEmail(email.replace(/^mailto:/i, '')) : null;
    // Their web designer's address is not theirs.
    return clean !== null && isGeneralAddress(clean) && clean.endsWith(`@${domain}`)
      ? clean
      : undefined;
  };
  const facts: SiteFacts = {};
  for (const page of read) {
    for (const o of organizations(page.body))
      Object.assign(facts, { ...fromData(o, own), ...facts });
  }
  const html = read.map((p) => decodeEntities(p.body)).join('\n');
  const email = facts.email ?? (html.match(EMAIL) ?? []).map(own).find(Boolean);
  // More than one number to ring on a page is a list of people or places: SAM takes none.
  const phones = new Set(
    [...html.matchAll(/href\s*=\s*["']?tel:([^"'\s>]+)/gi)].map((m) => {
      try {
        return normalizePhone(decodeURIComponent(m[1] ?? ''));
      } catch {
        return null;
      }
    }),
  );
  const phone = facts.phone ?? (phones.size === 1 ? [...phones][0] : null) ?? undefined;
  return {
    url: home.url.href,
    facts: keep({ ...facts, email, phone }),
    pages: read.map((p) => {
      const said = pageFacts(p.body);
      return {
        url: p.url.href,
        title: said.title === '' ? p.url.hostname : said.title,
        text: withoutPeople(said.text).slice(0, MAX_TEXT),
      };
    }),
  };
}

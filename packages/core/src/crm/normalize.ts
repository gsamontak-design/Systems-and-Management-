/**
 * Canonical forms for identity fields, so the same person or company always matches itself.
 * Each returns null when the value can't be a valid identifier.
 */

// Practical email check: one @, no spaces, a dotted domain with a 2+ letter TLD.
const EMAIL_PATTERN = /^[^\s@]+@([a-z0-9-]+\.)+[a-z]{2,}$/;
const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return normalizeDomain(domain) === null ? null : email;
}

/** Accepts "Example.com", "https://www.example.com/about", "example.com." and returns "example.com". */
export function normalizeDomain(raw: string): string | null {
  let d = raw.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  d = d.split(/[/?#]/, 1)[0] ?? '';
  d = d.replace(/:\d+$/, '').replace(/\.$/, '');
  if (d.startsWith('www.')) d = d.slice(4);
  return DOMAIN_PATTERN.test(d) ? d : null;
}

const PHONE_EXTENSION = /\s*(?:ext\.?|x)\s*\d+$/i;

/**
 * Keeps a leading + and digits; needs 7 to 15 digits (E.164 length). A "00" prefix becomes "+".
 * An extension ("x123", "ext. 4") is dropped. Letters or stray symbols make it invalid.
 */
export function normalizePhone(raw: string): string | null {
  const main = raw.trim().replace(PHONE_EXTENSION, '');
  if (!/^[+\d\s().-]+$/.test(main)) return null;
  let digits = main.replace(/[\s().-]/g, '');
  if (digits.startsWith('00')) digits = `+${digits.slice(2)}`;
  if (digits.lastIndexOf('+') > 0) return null;
  const count = digits.replace(/^\+/, '').length;
  return count >= 7 && count <= 15 ? digits : null;
}

/** The domain part of an email, if it's a business domain worth matching to a company. */
const FREE_MAIL = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'yandex.com',
  'zoho.com',
  'mail.com',
  'hotmail.co.uk',
  'outlook.de',
  'yahoo.co.uk',
  'yahoo.co.in',
  'yahoo.fr',
  'yahoo.de',
  'ymail.com',
  'rocketmail.com',
  'live.co.uk',
  'btinternet.com',
  'sky.com',
  'virginmedia.com',
  'pm.me',
  'fastmail.com',
  'tutanota.com',
  'gmx.de',
  'gmx.net',
  'gmx.at',
  'gmx.ch',
  'web.de',
  't-online.de',
  'freenet.de',
  'orange.fr',
  'wanadoo.fr',
  'free.fr',
  'laposte.net',
  'libero.it',
  'bluewin.ch',
  'comcast.net',
  'verizon.net',
  'att.net',
  'sbcglobal.net',
  'bigpond.com',
  'rediffmail.com',
  'yandex.ru',
  'mail.ru',
  'qq.com',
  '163.com',
  '126.com',
]);

export function companyDomainFromEmail(email: string): string | null {
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return FREE_MAIL.has(domain) ? null : domain;
}

const COMPANY_SUFFIX =
  /\s+(inc|incorporated|llc|ltd|limited|co|corp|corporation|company|gmbh|plc|pty|sa|bv|and)$/;

/** A company name for matching: "Bloom & Co., Ltd." and "bloom" both become "bloom". */
export function normalizeCompanyName(raw: string): string {
  let name = raw
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  for (let before = ''; before !== name;) {
    before = name;
    name = name.replace(COMPANY_SUFFIX, '');
  }
  return name;
}

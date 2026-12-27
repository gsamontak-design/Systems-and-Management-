import { emailDetails } from '../calls/emailDetails.js';
import { readAnyDocument, type Readers } from '../service/readPictures.js';
import { SamError } from '../errors.js';
import { normalizeEmail } from './normalize.js';

/** What a business card says. A person checks it before anything is saved. */
export interface CardDetails {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  jobTitle: string;
  company: string;
  website: string;
  address: string;
}

const TITLES = /^(?:mr|mrs|ms|miss|dr|prof)\.?\s+/i;
const WEB = /\b(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?:\/\S*)?/i;
/** "Ann-Marie O'Neil": two to four words of letters, each with a capital. */
const NAME =
  /^\p{Lu}[\p{L}'’.-]*(?:\s+(?:(?:van|von|de|der|da|di|al|bin)\s+)*\p{Lu}[\p{L}'’.-]*){1,3}$/u;

export function cardFromLines(raw: string[]): CardDetails {
  const lines = raw.map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l !== '');
  const text = lines.join('\n');
  // The card is written like the end of an email.
  const known = emailDetails(['Kind regards', '.', ...lines].join('\n'), { name: '', phone: null });
  const found = (field: string) => known.find((d) => d.field === field)?.value ?? '';
  const email = normalizeEmail(/[^\s@:<>]+@[^\s@<>]+\.[a-z]{2,}/i.exec(text)?.[0] ?? '') ?? '';
  const website =
    lines
      .filter((l) => !l.includes('@') || /www\./i.test(l))
      .map((l) => WEB.exec(l)?.[1])
      .find((x) => x !== undefined) ?? '';
  const jobTitle = found('jobTitle');
  const company = found('company');
  const own = email.split('@')[0]?.split(/[._-]/)[0] ?? '';
  const names = lines
    .map((l) => l.replace(TITLES, ''))
    .map((l) => (/\p{Ll}/u.test(l) ? l : l.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase()))) // prettier-ignore
    .filter((l) => NAME.test(l) && l !== company && l !== jobTitle && !known.some((d) => d.sentence === l)); // prettier-ignore
  // The email address often says which line is the person.
  const name =
    (own.length < 3 ? undefined : names.find((n) => n.toLowerCase().includes(own))) ??
    names[0] ??
    '';
  const [firstName = '', ...rest] = name.split(' ');
  const site =
    (website === '' ? (email.split('@')[1] ?? '') : website).split('.')[0]?.toLowerCase() ?? '';
  const squash = (l: string) => l.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const byName =
    site.length < 3
      ? undefined
      : lines.find((l) => l !== name && !/[@/]|www\./i.test(l) && squash(l).includes(site.replace(/-/g, ''))); // prettier-ignore
  return {
    firstName,
    lastName: rest.join(' '),
    email,
    phone: found('phone'),
    jobTitle,
    company: company || (byName ?? ''),
    website,
    address: found('address'),
  };
}

/** Reads a photo of a card on this Mac. Nothing is saved. */
export async function readCard(
  file: { name: string; data: string },
  readers: Readers,
): Promise<CardDetails> {
  const card = cardFromLines(
    await readAnyDocument(file.name, Buffer.from(file.data, 'base64'), readers),
  );
  if (Object.values(card).every((v) => v === '')) {
    throw new SamError('VALIDATION', 'SAM found no name, phone or email in it. Try a sharper photo.'); // prettier-ignore
  }
  return card;
}

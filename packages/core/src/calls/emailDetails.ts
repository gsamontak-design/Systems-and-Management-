import { normalizeEmail, normalizePhone } from '../crm/normalize.js';

/** A detail an email gives about its sender, with the line it stands in. */
export interface FoundDetail {
  field: 'phone' | 'jobTitle' | 'address' | 'company' | 'email';
  value: string;
  sentence: string;
}

const CLOSING =
  /^(?:(?:kind|best|warm|many)\s+)?(?:regards|wishes|thanks|thank you|cheers|sincerely|yours(?: (?:sincerely|faithfully|truly))?|best|all the best|--)\s*[,.!]?$/i;
const JOB =
  /\b(?:manager|director|owner|founder|co-founder|ceo|cto|cfo|coo|president|partner|head of|lead|officer|engineer|developer|designer|assistant|administrator|coordinator|buyer|consultant|accountant|bookkeeper|supervisor|specialist|analyst|executive|secretary|chef|architect|producer|editor)\b/i;
const COMPANY_END = /\b(?:ltd|limited|llc|inc|plc|gmbh|llp|b\.?v\.?|pty|co)\.?$/i;
const STREET =
  /^(?:unit|suite|flat|floor|\d+[a-z]?(?:-\d+)?)\b.*\b(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|way|close|court|ct|place|pl|square|sq|boulevard|blvd|park|row|terrace|crescent|highway|hwy)\b/i;
const POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b|\b[A-Z]{2} \d{5}(?:-\d{4})?\b/;
const PHONE = /(?:\+|\b)\d[\d ().-]{6,18}\d\b/;
const PHONE_LABEL = /^(?:m|t|p|c|mob|mobile|cell|tel|telephone|phone|direct|office)\b\s*[:.]?/i;

const sameEnd = (a: string, b: string) => {
  const digits = (s: string) => s.replace(/\D/g, '').slice(-9);
  return digits(a) === digits(b);
};
const phoneIn = (s: string) => {
  const found = PHONE.exec(s)?.[0];
  return found === undefined ? null : normalizePhone(found);
};

/** The lines below "Kind regards" or the sender's own name, at the end of an email. */
function signature(lines: string[], name: string): string[] {
  const own = (l: string) => name !== '' && l.toLowerCase() === name.toLowerCase();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (lines.length - i <= 12 && CLOSING.test(line)) {
      const rest = lines.slice(i + 1);
      // The first line is the sender's name, maybe written another way.
      return own(rest[0] ?? '') || !JOB.test(rest[0] ?? '') ? rest.slice(1) : rest;
    }
  }
  const at = lines.findLastIndex((l, i) => own(l) && lines.length - i <= 10);
  return at === -1 ? [] : lines.slice(at + 1);
}

/**
 * New details in an email: what its signature says, and plain sentences such as "my new number
 * is …". Only clear cases count, as a wrong guess costs a person more than a missed one.
 * `known` is what the contact has now: a signature that also shows the known phone changes nothing.
 */
export function emailDetails(
  text: string,
  known: { name: string; phone: string | null },
): FoundDetail[] {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const out = new Map<FoundDetail['field'], FoundDetail>();
  const add = (field: FoundDetail['field'], value: string, sentence: string) => {
    const tidy = value.replace(/^[\s,;:|–-]+|[\s,;:|–.-]+$/g, '');
    if (tidy !== '' && tidy.length <= 200 && !out.has(field)) {
      out.set(field, { field, value: tidy, sentence });
    }
  };

  for (const s of lines.flatMap((l) => l.split(/(?<=[.!?])\s+/))) {
    const phone =
      /\b(?:new|changed)\b.*\b(?:number|phone|mobile|cell)\b/i.test(s) &&
      !/\b(?:his|her|their|order|invoice|account)\b/i.test(s)
        ? phoneIn(s)
        : null;
    if (phone !== null) add('phone', phone, s);
    const email = /\bmy new e-?mail(?: address)? is:?\s+(\S+@\S+)/i.exec(s)?.[1];
    const address = email === undefined ? null : normalizeEmail(email.replace(/[.,;!>)]+$/, ''));
    if (address !== null) add('email', address, s);
    const moved = /\b(?:my|our) new address is:?\s+(.+)$/i.exec(s)?.[1];
    if (moved !== undefined) add('address', moved, s);
    const job =
      /\bI(?:'m| am|’m) now (?:the |an? )?(.{3,80}?) (?:at|of|with|for) (.{2,80}?)[.!]?$/i.exec(s);
    if (job?.[1] !== undefined && job[2] !== undefined && JOB.test(job[1])) {
      add('jobTitle', job[1], s);
      add('company', job[2], s);
    }
  }

  const end = signature(lines, known.name).slice(0, 10);
  const phones = end.flatMap((line) =>
    line
      .split(/\s*[|•·]\s*/)
      .filter((part) => !/^f(?:ax)?\b/i.test(part))
      .flatMap((part) => {
        const phone = phoneIn(part);
        const bare = part.replace(PHONE_LABEL, '').replace(PHONE, '').trim() === '';
        return phone === null || !bare ? [] : [{ phone, line }];
      }),
  );
  const now = known.phone;
  const first = phones[0];
  if (first !== undefined && (now === null || !phones.some((p) => sameEnd(p.phone, now)))) {
    add('phone', first.phone, first.line);
  }
  for (const [i, line] of end.entries()) {
    if (/@|https?:|www\./i.test(line) || line.length > 120) continue;
    if (i < 3 && JOB.test(line) && !/[.!?]$/.test(line) && !STREET.test(line)) {
      const [title = '', company] = line.split(/\s*[|•·]\s*|,\s+|\s+(?:at|@)\s+/i);
      if (JOB.test(title)) {
        add('jobTitle', title, line);
        if (company !== undefined && !JOB.test(company) && phoneIn(company) === null) {
          add('company', company, line);
        }
        continue;
      }
    }
    if (i < 4 && COMPANY_END.test(line)) add('company', line, line);
    if (STREET.test(line)) {
      const next = end[i + 1] ?? '';
      const more = !POSTCODE.test(line) && POSTCODE.test(next) && phoneIn(next) === null;
      const whole = more ? `${line.replace(/,$/, '')}, ${next}` : line;
      add('address', whole, whole);
    }
  }
  return [...out.values()];
}

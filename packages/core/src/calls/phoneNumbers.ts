import { normalizePhone } from '../crm/normalize.js';

/**
 * Phone numbers as they are dialled: +, country code, number. People write them in the way of
 * their own country, so SAM needs to know which country a number without a + is from.
 */

/** Countries whose calls SAM can place from numbers written without a country code. */
export const DIAL_CODES: Record<string, string> = Object.fromEntries(
  `GB44 US1 CA1 IE353 AU61 NZ64 IN91 ZA27 SG65 MY60 PH63 HK852 AE971 SA966 QA974 KW965 IL972
   PK92 BD880 LK94 NP977 KE254 NG234 GH233 UG256 TZ255 EG20 MA212 FR33 DE49 ES34 PT351 IT39
   NL31 BE32 LU352 CH41 AT43 DK45 SE46 NO47 FI358 IS354 PL48 CZ420 SK421 HU36 RO40 BG359 GR30
   CY357 MT356 HR385 SI386 RS381 EE372 LV371 LT370 UA380 TR90 BR55 MX52 AR54 CL56 CO57 PE51
   JP81 KR82 TW886 TH66 VN84 ID62`
    .split(/\s+/)
    .map((x) => [x.slice(0, 2), x.slice(2)]),
);

/** The number to dial, such as +447700900456, or null when it can't be made out. */
export function dialNumber(raw: string, country: string | null): string | null {
  const phone = normalizePhone(raw.replace(/\(0\)/g, ''));
  if (phone === null) return null;
  const code = country === null ? undefined : DIAL_CODES[country];
  let full = phone;
  if (!phone.startsWith('+')) {
    if (code === undefined) return null;
    // Italy keeps its leading 0; North America writes an optional 1; elsewhere one 0 goes.
    const national =
      code === '1'
        ? phone.replace(/^1(?=\d{10}$)/, '')
        : code === '39'
          ? phone
          : phone.replace(/^0/, '');
    if (code === '1' && national.length !== 10) return null;
    full = `+${code}${national}`;
  }
  return /^\+[1-9]\d{7,14}$/.test(full) ? full : null;
}

/** Ranges that cost the caller extra: the known premium, revenue-share and satellite ones. */
const PREMIUM = [
  /^\+44(?:9|87|84|70|118)/,
  /^\+1(?:900|\d{3}976)\d/,
  /^\+35315\d{8}$/,
  /^\+61190/,
  /^\+64900/,
  /^\+338[19]/,
  /^\+49(?:900|137|180|118)/,
  /^\+34(?:80[3-7]|90[5-7])/,
  /^\+39(?:89|1[46]4)/,
  /^\+31(?:90|18\d{2}$)/,
  /^\+3290/,
  /^\+41(?:90|18)/,
  /^\+43(?:9|82)/,
  /^\+46(?:900|939|944)/,
  /^\+(?:979|87|88[1238])/,
];

/** Why SAM doesn't dial it, in plain words, or null when it may. */
export function refusedNumber(raw: string, country: string | null): string | null {
  if (raw.replace(/\D/g, '').length < 7) {
    return 'SAM doesn’t call emergency and other short numbers. Use your own phone for those.';
  }
  const full = dialNumber(raw, country);
  if (full === null) {
    return country === null
      ? 'This number has no country code. Write it as +44…, or choose your country under Calls > Set up.'
      : 'This doesn’t look like a phone number that can be called.';
  }
  return PREMIUM.some((r) => r.test(full))
    ? 'This is a premium number, which can cost a lot. SAM doesn’t call those.'
    : null;
}

export interface FoundNumber {
  /** As it is written there. */
  written: string;
  number: string;
  /** The words just before it, with any digits hidden: how SAM finds it in the next email. */
  before: string;
}

const DATE = /^(?:\d{4}[-./ ]\d{1,2}[-./ ]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})/;

/** Every phone number in a text, with where it stands. */
export function numbersIn(text: string, country: string | null): FoundNumber[] {
  const found: FoundNumber[] = [];
  for (const m of text.matchAll(/(?<![\w+.@/-])(?:\+|\(\+?)?\d[\d ().-]{5,20}\d(?![\w@])/g)) {
    const written = m[0].trim();
    if (DATE.test(written)) continue;
    const number = dialNumber(written, country);
    if (number === null || found.some((f) => f.number === number)) continue;
    const before = text
      .slice(Math.max(0, m.index - 120), m.index)
      .toLowerCase()
      .replace(/\d+/g, '#')
      .split(/\s+/)
      .filter((w) => w !== '')
      .slice(-3)
      .join(' ');
    found.push({ written, number, before });
  }
  return found;
}

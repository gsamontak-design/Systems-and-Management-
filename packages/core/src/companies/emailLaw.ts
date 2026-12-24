/**
 * Whether a first advertising email to a company's general address (info@) needs that company's
 * consent, by the country the company is in. Facts for a person to go by, not legal advice.
 * Europe: Fieldfisher, "Email marketing across Europe", January 2024, for a non-personal address.
 * Elsewhere: Canada's CASL, Australia's Spam Act and New Zealand's Unsolicited Electronic Messages
 * Act start from consent; the USA's CAN-SPAM does not.
 */
export type EmailRule = 'consent' | 'allowed' | 'unknown';

const CONSENT = new Set('AT AU BG CA CH CY CZ DE DK ES GR IT LT MT NL NZ PL RO'.split(' '));
const ALLOWED = new Set('BE EE FI FR GB HR HU IE LU LV NO PT SE SI SK US'.split(' '));

export const emailRule = (country: string): EmailRule =>
  CONSENT.has(country) ? 'consent' : ALLOWED.has(country) ? 'allowed' : 'unknown';

const CODES =
  `AD AE AF AG AL AM AO AR AT AU AZ BA BB BD BE BF BG BH BI BJ BN BO BR BS BT BW BY BZ CA CD CF CG
   CH CI CL CM CN CO CR CU CV CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FM FR GA GB GD GE GH
   GM GN GQ GR GT GW GY HK HN HR HT HU ID IE IL IN IQ IR IS IT JM JO JP KE KG KH KI KM KN KP KR KW
   KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MO MR MT MU MV MW MX MY MZ NA
   NE NG NI NL NO NP NR NZ OM PA PE PG PH PK PL PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK
   SL SM SN SO SR SS ST SV SY SZ TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VN
   VU WS XK YE ZA ZM ZW`.split(/\s+/);
const names = new Intl.DisplayNames(['en'], { type: 'region' });

export interface EmailCountry {
  code: string;
  name: string;
  rule: EmailRule;
}
export const EMAIL_COUNTRIES: readonly EmailCountry[] = CODES.map((code) => ({
  code,
  name: names.of(code) ?? code,
  rule: emailRule(code),
})).sort((a, b) => a.name.localeCompare(b.name));

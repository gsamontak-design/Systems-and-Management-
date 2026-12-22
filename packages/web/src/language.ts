import { createElement, Fragment, isValidElement, type ReactNode } from 'react';

/**
 * SAM's screens in someone's own language. Screens are written in plain English; while they
 * are built, every sentence of SAM's own is wrapped so that it is looked up here as it is
 * drawn (see languages/words.ts). What has no translation stays English.
 *
 * The language is known before any screen loads (main.tsx) and stays until the page is loaded
 * again, so a lookup is one step in a table and nothing has to be drawn twice.
 */
export interface Language {
  code: string;
  /** In its own words, so people find it whatever is on screen now. */
  name: string;
  /** For dates and numbers. */
  locale: string;
  rightToLeft?: true;
}
export const LANGUAGES: Language[] = [
  { code: 'en', name: 'English', locale: 'en' },
  { code: 'de', name: 'Deutsch', locale: 'de' },
  { code: 'fr', name: 'Français', locale: 'fr' },
  { code: 'es', name: 'Español', locale: 'es' },
  { code: 'hi', name: 'हिन्दी', locale: 'hi' },
  // Numbers inside sentences are 1, 2, 3, so dates are too.
  { code: 'bn', name: 'বাংলা', locale: 'bn-u-nu-latn' },
];

/** One text, or one for each form the language has for a count ("one", "other"...). */
export type Words = Record<string, string | Partial<Record<Intl.LDMLPluralRule, string>>>;

let now: Language = { code: 'en', name: 'English', locale: 'en' };
let words: Words = {};
let plural = new Intl.PluralRules('en');

const SAVED = 'sam-language';
/** The language last used on this computer; before signing in nobody's own is known. */
export function savedLanguage(): string {
  try {
    return localStorage.getItem(SAVED) ?? 'en';
  } catch {
    return 'en';
  }
}
export function rememberLanguage(code: string): void {
  localStorage.setItem(SAVED, code);
}

export function setWords(language: Language, table: Words): void {
  now = language;
  words = table;
  plural = new Intl.PluralRules(language.locale);
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language.code;
  document.documentElement.dir = language.rightToLeft === true ? 'rtl' : 'ltr';
}

/** Loads the words of the language last used here, before the first screen is drawn. */
export async function startLanguage(): Promise<void> {
  const wanted = LANGUAGES.find((l) => l.code === savedLanguage());
  if (wanted === undefined || wanted.code === 'en') return;
  try {
    setWords(wanted, (await TABLES[wanted.code]?.()) ?? {});
  } catch {
    // The file with the words didn't load: English still works.
  }
}
const TABLES: Record<string, (() => Promise<Words>) | undefined> = {
  de: () => import('./languages/de.json').then((m) => m.default),
  fr: () => import('./languages/fr.json').then((m) => m.default),
  es: () => import('./languages/es.json').then((m) => m.default),
  hi: () => import('./languages/hi.json').then((m) => m.default),
  bn: () => import('./languages/bn.json').then((m) => m.default),
};

export const languageNow = (): string => now.code;
/** For dates and numbers. In English the computer's own way of writing them stays. */
export const locale = (): string | undefined => (now.code === 'en' ? undefined : now.locale);

const PLACE = /\{(\d+)\}/;
const fill = (text: string, values: unknown[]): string =>
  values.length === 0
    ? text
    : text
        .split(PLACE)
        .map((s, i) => (i % 2 === 0 ? s : String((values[Number(s)] ?? '') as string | number)))
        .join('');

/** Own words only: never "constructor" and the like. */
const find = (key: string) => (Object.hasOwn(words, key) ? words[key] : undefined);

function text(key: string): string {
  const w = find(key);
  return typeof w === 'string' ? w : (w?.other ?? key);
}
function counted(n: number, one: string, many: string): string {
  const w = find(many);
  if (w === undefined) return n === 1 ? one : many;
  return typeof w === 'string' ? w : (w[plural.select(n)] ?? w.other ?? many);
}

/** A sentence of SAM's own, with values in its {0} places. */
export const t = (key: string, ...values: unknown[]): string => fill(text(key), values);
/** The same, asked for by hand where a name comes from a list or the server but is SAM's own. */
export const say = t;
/** The same for a count: `many` is what is looked up. */
export const tn = (n: number, one: string, many: string, ...values: unknown[]): string =>
  fill(counted(n, one, many), values);

/** Between tags the values can be tags themselves. */
function drawn(sentence: string, values: ReactNode[]): ReactNode {
  if (values.length === 0) return sentence;
  const parts = sentence
    .split(PLACE)
    .map((s, i) => (i % 2 === 0 ? s : values[Number(s)]))
    .filter((p) => p !== '' && p !== null && p !== undefined && typeof p !== 'boolean');
  if (parts.some((p) => isValidElement(p) || typeof p === 'object')) {
    return createElement(Fragment, null, ...parts);
  }
  return parts.map(String).join('');
}
export const tx = (key: string, ...values: ReactNode[]): ReactNode => drawn(text(key), values);
export const txn = (n: number, one: string, many: string, ...values: ReactNode[]): ReactNode =>
  drawn(counted(n, one, many), values);

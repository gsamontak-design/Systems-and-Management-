import { locale } from './language.js';

/** core's SpeechStatus. */
export interface Speech {
  ready: boolean;
  problem: string | null;
  languages: { id: string; installed: boolean }[];
  best: string | null;
}

/** "en_GB" as "British English". */
export function languageName(id: string): string {
  try {
    return new Intl.DisplayNames(locale(), { type: 'language' }).of(id.replace('_', '-')) ?? id;
  } catch {
    return id;
  }
}

/** The languages SAM offers for help articles and chat, as short codes. */
export const LANGUAGES = [
  ...['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'tr', 'sv', 'da', 'fi', 'no', 'cs', 'ro'],
  ...['hu', 'el', 'ru', 'uk', 'ar', 'he', 'hi', 'zh', 'ja', 'ko', 'vi', 'id'],
] as const;
export type Language = (typeof LANGUAGES)[number];

/** "es" becomes "Spanish". */
export const languageName = (code: string): string =>
  new Intl.DisplayNames('en', { type: 'language' }).of(code) ?? code;

/** Letters that only one language here uses (or nearly so), most telling first. */
const LETTERS: [RegExp, Language][] = [
  [/[\u3040-\u30ff]/, 'ja'],
  [/[\uac00-\ud7af]/, 'ko'],
  [/[\u4e00-\u9fff]/, 'zh'],
  [/[\u0590-\u05ff]/, 'he'],
  [/[\u0600-\u06ff]/, 'ar'],
  [/[\u0900-\u097f]/, 'hi'],
  [/[\u0370-\u03ff]/, 'el'],
  [/[іїєґ]/i, 'uk'],
  [/[\u0400-\u04ff]/, 'ru'],
];

/** Everyday little words; a message with more of one list than any other is in that language. */
const WORDS: Partial<Record<Language, string>> = {
  en: 'the and you your is are do does can how what when where which have has with for my it this that not hello hi thanks thank please would there we of to',
  es: 'el los las una es está son qué que cómo como cuándo dónde cuál para con por mi hola gracias quiero puedo tienen hacen se del pero muy cuánto cuesta ustedes',
  fr: 'le les des une est sont vous je nous que quoi comment quand où quel quelle pour avec dans mon ma bonjour merci pouvez puis avez pas du et combien votre',
  de: 'der die das ein eine ist sind sie ich wir wie was wann wo welche für mit mein meine hallo danke bitte kann können haben nicht und auf zu ihr',
  it: 'il gli una è sono che come quando dove quale per con mio mia ciao grazie posso avete vorrei non del della di quanto costa siete buongiorno',
  pt: 'os uma é são você vocês que como quando onde qual para com meu minha olá obrigado obrigada posso têm não do da em quanto custa fazem',
  nl: 'het een is zijn jullie ik wij hoe wat wanneer waar welke voor met mijn hallo bedankt kan kunnen hebben niet en van op naar',
  pl: 'jest są czy jak co kiedy gdzie który dla mój moja cześć dziękuję proszę mogę macie nie się na do ile kosztuje dzień dobry',
};
const LISTS = Object.entries(WORDS).map(([l, w]) => [l, new Set(w.split(' '))] as const);

/**
 * The language a short message is written in, or null when it can't be told ("ok", a name).
 * shortcut: only the languages with a word list or their own letters; others are not noticed.
 */
export function guessLanguage(text: string): Language | null {
  const letters = LETTERS.find(([pattern]) => pattern.test(text));
  if (letters !== undefined) return letters[1];
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scores = LISTS.map(([language, list]) => ({
    language: language as Language,
    n: words.filter((w) => list.has(w)).length,
  })).sort((a, b) => b.n - a.n);
  const [best, next] = scores;
  return best === undefined || best.n === 0 || best.n === next?.n ? null : best.language;
}

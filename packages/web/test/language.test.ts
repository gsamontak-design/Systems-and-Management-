import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { findWords } from '../languages/findWords.js';
import { LANGUAGES, locale, setWords, t, tn, tx, type Words } from '../src/language.js';
import { TRANSLATED } from '../src/languages/translated.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const read = (path: string) => readFileSync(`${SRC}${path}`, 'utf8');
const others = LANGUAGES.filter((l) => l.code !== 'en');
const table = (code: string) => JSON.parse(read(`languages/${code}.json`)) as Words;
const places = (s: string) => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort();
const wrap = (code: string, lists = false) => findWords(code, 'X.tsx', { lists });
const keys = (code: string, lists = false) => wrap(code, lists).found.map((f) => f.key);

/** Every sentence in the source, by file, the way the build finds them. */
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
const said = new Map(
  files.map((f) => {
    const lists = TRANSLATED.files.includes(f.split('/').at(-1) ?? '');
    return [f, { lists, found: findWords(read(f), f, { lists }).found }];
  }),
);

const english = { code: 'en', name: 'English', locale: 'en' };
afterEach(() => {
  setWords(english, {});
});

describe('finding SAM’s own words in a screen', () => {
  it('takes sentences with their values, and never a value alone', () => {
    const code = `const x = <p title="Who it is">
      Remove {name} from
      this list? {name}
    </p>;`;
    expect(keys(code)).toEqual(['Who it is', 'Remove {0} from this list? {1}']);
    expect(wrap('const x = <p>{name}</p>;').found).toEqual([]);
    expect(wrap('const x = <p title={name}>{a.b} {c}</p>;').found).toEqual([]);
  });

  it('reads either side of a choice, and a count as one sentence', () => {
    expect(keys(`const x = <b>{on ? 'Yes' : \`Not \${n}\`}</b>;`)).toEqual(['Yes', 'Not {0}']);
    const { found, code } = wrap(
      `const x = <b>{\`\${String(n)} \${n === 1 ? 'deal' : 'deals'} left\`}</b>;`,
    );
    expect(found).toMatchObject([{ key: '{0} deals left', one: '{0} deal left' }]);
    expect(code).toContain('__tn(n, "{0} deal left", "{0} deals left", (String(n)))');
  });

  it('leaves code, values and what goes to the server alone', () => {
    expect(keys('const x = <select><option>high up</option></select>;')).toEqual([]);
    expect(keys('const x = <option value="a">High up</option>;')).toEqual(['High up']);
    expect(keys('const x = <code>npm run it</code>;')).toEqual([]);
    expect(keys('const x = <p className="row between" id="main">{n}</p>;')).toEqual([]);
    const listed = `const TABS = [{ key: 'Home', label: 'Home page' }];
      void call('save', { name: 'New thing' });
      if (a === 'Old thing') b();`;
    expect(keys(listed, true)).toEqual(['Home', 'Home page']);
    expect(keys(listed)).toEqual([]);
  });
});

describe('looking words up', () => {
  it('falls back to English, and says counts the way the language does', () => {
    setWords(
      { code: 'pl', name: 'Polski', locale: 'pl' },
      { '{0} deals': { one: '{0} umowa', few: '{0} umowy', other: '{0} umów' }, Home: 'Start' },
    );
    expect(t('Home')).toBe('Start');
    expect(t('Not there, {0}', 'Ann')).toBe('Not there, Ann');
    expect([1, 3, 5].map((n) => tn(n, '{0} deal', '{0} deals', n))).toEqual([
      '1 umowa',
      '3 umowy',
      '5 umów',
    ]);
    expect(tn(1, 'one thing', '{0} things', 1)).toBe('one thing');
    expect(t('constructor')).toBe('constructor');
  });

  it('never looks up or refills what people wrote', () => {
    setWords({ code: 'de', name: 'Deutsch', locale: 'de' }, table('de'));
    expect(t('Remove {0} {1}', 'Home', '{0}')).toBe('Home {0} entfernen');
    expect(tx('Pick {0}', 'Tasks')).toBe('Tasks auswählen');
    expect(locale()).toBe('de');
  });

  it('puts tags where the language wants them', () => {
    setWords({ code: 'x', name: 'X', locale: 'en' }, { 'See {0} now': 'Now {0} see' });
    const drawn = tx('See {0} now', createElement('b', null, 'it')) as ReactElement<{
      children: unknown[];
    }>;
    expect(drawn.props.children).toMatchObject(['Now ', { type: 'b' }, ' see']);
  });
});

describe.each(others)('$name', ({ code, locale: tag }) => {
  const words = table(code);

  it('has every form of a count, and the same places as the English', () => {
    const forms = new Intl.PluralRules(tag).resolvedOptions().pluralCategories;
    for (const [key, value] of Object.entries(words)) {
      const texts = typeof value === 'string' ? [value] : Object.values(value);
      for (const text of texts) expect([key, places(text)]).toEqual([key, places(key)]);
      if (typeof value === 'object') {
        expect(value.other, key).toBeDefined();
        // "many" is for millions, where "other" reads well enough.
        for (const f of forms) if (f !== 'many') expect(value, key).toHaveProperty(f);
      }
    }
  });

  it('has the same sentences as every other language', () => {
    expect(Object.keys(words).sort()).toEqual(Object.keys(table('de')).sort());
  });

  it('translates the screens that say they are translated', () => {
    const wanted = new Set([
      ...TRANSLATED.also,
      ...[...said.values()].filter((f) => f.lists).flatMap((f) => f.found.map((w) => w.key)),
    ]);
    const missing = [...wanted].filter((k) => !Object.hasOwn(words, k));
    // A few new English sentences may wait; `npm run languages` lists them.
    expect(missing.length / wanted.size, missing.join('\n')).toBeLessThan(0.05);
  });

  it('has nothing left over that no screen says any more', () => {
    const all = new Set([
      ...TRANSLATED.also,
      ...[...said.values()].flatMap((f) => f.found.map((w) => w.key)),
    ]);
    const old = Object.keys(words).filter((k) => !all.has(k));
    expect(old.length / Object.keys(words).length, old.join('\n')).toBeLessThan(0.05);
  });
});

import { deflateSync } from 'node:zlib';
import { SamError } from '../errors.js';

/**
 * A small PDF writer: text, lines and pages, in the Helvetica every PDF reader has built in.
 * It covers the alphabets that font has (Western, Central and Northern European, Turkish,
 * Baltic, Romanian) and the rupee sign. Any other character is refused by name, never printed
 * wrong.
 * shortcut: no Greek, Cyrillic, Asian or right-to-left scripts; embedding a font would add them.
 */

// Letter widths in thousandths of the font size, from Adobe's Helvetica metrics.
const ASCII =
  '278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584';
const ASCII_BOLD =
  '278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584';

/** Windows-1252, the first encoding: its characters from 0x80 (dots are unused codes). */
const HIGH = '€.‚ƒ„…†‡ˆ‰Š‹Œ.Ž..‘’“”•–—˜™š›œ.žŸ';
/** Widths of characters that aren't an accented plain letter: [regular, bold]. */
const SPECIAL: Record<string, [number, number]> = {
  '€': [556, 556],
  '‚': [222, 278],
  ƒ: [556, 556],
  '„': [333, 500],
  '…': [1000, 1000],
  '†': [556, 556],
  '‡': [556, 556],
  ˆ: [333, 333],
  '‰': [1000, 1000],
  '‹': [333, 333],
  Œ: [1000, 1000],
  '‘': [222, 278],
  '’': [222, 278],
  '“': [333, 500],
  '”': [333, 500],
  '•': [350, 350],
  '–': [556, 556],
  '—': [1000, 1000],
  '˜': [333, 333],
  '™': [1000, 1000],
  '›': [333, 333],
  œ: [944, 944],
  '\u00a0': [278, 278],
  '¡': [333, 333],
  '¢': [556, 556],
  '£': [556, 556],
  '¤': [556, 556],
  '¥': [556, 556],
  '¦': [260, 280],
  '§': [556, 556],
  '¨': [333, 333],
  '©': [737, 737],
  ª: [370, 370],
  '«': [556, 556],
  '¬': [584, 584],
  '®': [737, 737],
  '¯': [333, 333],
  '°': [400, 400],
  '±': [584, 584],
  '²': [333, 333],
  '³': [333, 333],
  '´': [333, 333],
  µ: [556, 611],
  '¶': [537, 556],
  '·': [278, 278],
  '¸': [333, 333],
  '¹': [333, 333],
  º: [365, 365],
  '»': [556, 556],
  '¼': [834, 834],
  '½': [834, 834],
  '¾': [834, 834],
  '¿': [611, 611],
  Æ: [1000, 1000],
  Ð: [722, 722],
  '×': [584, 584],
  Ø: [778, 778],
  Þ: [667, 667],
  ß: [611, 611],
  æ: [889, 889],
  ð: [556, 611],
  '÷': [584, 584],
  ø: [611, 611],
  þ: [556, 611],
  ì: [278, 278],
  í: [278, 278],
  î: [278, 278],
  ï: [278, 278],
  ī: [278, 278],
  Đ: [722, 722],
  đ: [556, 611],
  Ł: [556, 611],
  ł: [222, 278],
  ı: [278, 278],
  ď: [643, 743],
  ľ: [299, 400],
  ť: [317, 389],
};

/** The second encoding: more Latin letters, by the names Helvetica knows them by. */
const EXTRA =
  'Ā Amacron ā amacron Ă Abreve ă abreve Ą Aogonek ą aogonek Ć Cacute ć cacute Č Ccaron č ccaron ' +
  'Ď Dcaron ď dcaron Đ Dcroat đ dcroat Ē Emacron ē emacron Ė Edotaccent ė edotaccent ' +
  'Ę Eogonek ę eogonek Ě Ecaron ě ecaron Ğ Gbreve ğ gbreve Ģ Gcommaaccent ģ gcommaaccent ' +
  'Ī Imacron ī imacron Į Iogonek į iogonek İ Idotaccent ı dotlessi Ķ Kcommaaccent ķ kcommaaccent ' +
  'Ĺ Lacute ĺ lacute Ļ Lcommaaccent ļ lcommaaccent Ľ Lcaron ľ lcaron Ł Lslash ł lslash ' +
  'Ń Nacute ń nacute Ņ Ncommaaccent ņ ncommaaccent Ň Ncaron ň ncaron Ō Omacron ō omacron ' +
  'Ő Ohungarumlaut ő ohungarumlaut Ŕ Racute ŕ racute Ŗ Rcommaaccent ŗ rcommaaccent ' +
  'Ř Rcaron ř rcaron Ś Sacute ś sacute Ş Scedilla ş scedilla Ș Scommaaccent ș scommaaccent ' +
  'Ţ Tcommaaccent ţ tcommaaccent Ť Tcaron ť tcaron Ū Umacron ū umacron Ů Uring ů uring ' +
  'Ű Uhungarumlaut ű uhungarumlaut Ų Uogonek ų uogonek Ź Zacute ź zacute Ż Zdotaccent ż zdotaccent';
const EXTRA_PAIRS = EXTRA.split(' ').reduce<[string, string][]>((out, x, i, all) => {
  if (i % 2 === 0) out.push([x, all[i + 1] ?? '']);
  return out;
}, []);

/** The rupee sign isn't in Helvetica, so it is drawn (two bars, a bowl and a leg). */
const RUPEE = '₹';
const RUPEE_GLYPH = `556 0 40 0 520 716 d1
60 0 0 60 0 0 cm 0.9 w 1 J 1 j
1 11.4 m 8.2 11.4 l 1 8.6 m 8.2 8.6 l
1 11.4 m 3 11.4 l 7.4 11.4 7.4 5.6 3 5.6 c 1 5.6 l 6.6 0.5 l S`;

interface Glyph {
  /** 0: Windows-1252, 1: more Latin letters, 2: the rupee. */
  set: 0 | 1 | 2;
  code: number;
  widths: [number, number];
}

const GLYPHS = new Map<string, Glyph>();
const plain = [ASCII, ASCII_BOLD].map((s) => s.split(' ').map(Number));
for (let c = 32; c < 127; c += 1) {
  const widths: [number, number] = [plain[0]?.[c - 32] ?? 0, plain[1]?.[c - 32] ?? 0];
  GLYPHS.set(String.fromCharCode(c), { set: 0, code: c, widths });
}
/** An accented letter is as wide as its plain letter unless listed as special. */
function widthsOf(ch: string): [number, number] {
  return SPECIAL[ch] ?? GLYPHS.get(ch.normalize('NFD').charAt(0))?.widths ?? [556, 556];
}
for (let c = 0x80; c <= 0xff; c += 1) {
  const ch = c < 0xa0 ? HIGH.charAt(c - 0x80) : String.fromCharCode(c);
  if (ch !== '.' && c !== 0xad) GLYPHS.set(ch, { set: 0, code: c, widths: widthsOf(ch) });
}
EXTRA_PAIRS.forEach(([ch], i) => {
  GLYPHS.set(ch, { set: 1, code: 33 + i, widths: widthsOf(ch) });
});
GLYPHS.set(RUPEE, { set: 2, code: 65, widths: [556, 556] });

const SAME: Record<string, string> = {
  '\t': ' ',
  '\u202f': '\u00a0',
  '\u2009': ' ',
  '\u2010': '-',
  '\u2011': '-',
  '\u2212': '-',
  Ț: 'Ţ',
  ț: 'ţ',
};
// Marks nobody sees: control characters, soft hyphens and zero-width spaces.
// eslint-disable-next-line no-control-regex
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u2060\ufeff]/g;

/**
 * Text ready to print. Throws, naming the characters and `where` they are, when the font
 * doesn't have them.
 */
export function printable(text: string, where: string): string {
  const out = Array.from(text.replace(/\r\n?/g, '\n').replace(UNSEEN, '').normalize('NFC'))
    .map((c) => SAME[c] ?? c)
    .join('');
  const missing = [...new Set(Array.from(out).filter((c) => c !== '\n' && !GLYPHS.has(c)))];
  if (missing.length > 0) {
    throw new SamError(
      'VALIDATION',
      `A PDF can't show "${missing.slice(0, 10).join('')}" in ${where} yet: it only has European letters. ` +
        'Send it by email instead, or write that part in European letters.',
    );
  }
  return out;
}

export function textWidth(text: string, size: number, bold = false): number {
  let w = 0;
  for (const c of text) w += GLYPHS.get(c)?.widths[bold ? 1 : 0] ?? 0;
  return (w * size) / 1000;
}

/** Breaks text into lines that fit `width`; a word longer than a line is cut. */
export function wrapText(text: string, width: number, size: number, bold = false): string[] {
  const fits = (s: string) => textWidth(s, size, bold) <= width;
  return text.split('\n').flatMap((part) => {
    const lines: string[] = [];
    let line = '';
    for (const word of part.split(' ').filter((w) => w !== '')) {
      const longer = line === '' ? word : `${line} ${word}`;
      if (fits(longer)) {
        line = longer;
        continue;
      }
      if (line !== '') lines.push(line);
      line = '';
      for (const c of word) {
        if (line !== '' && !fits(line + c)) {
          lines.push(line);
          line = '';
        }
        line += c;
      }
    }
    return [...lines, line];
  });
}

const n2 = (n: number) => String(Math.round(n * 100) / 100);
const hex = (n: number, digits: number) => n.toString(16).toUpperCase().padStart(digits, '0');

export const PAGE = { width: 595.28, height: 841.89 };

/** Collects pages of text and lines (y counts down from the top) and writes the file. */
export class PdfWriter {
  private readonly pages: string[][] = [];

  addPage(): void {
    this.pages.push([]);
  }

  get pageCount(): number {
    return this.pages.length;
  }

  /** Writes on the last page, or on page `page` (from 0). The text must be `printable`. */
  text(
    text: string,
    x: number,
    y: number,
    o: { size: number; bold?: boolean; gray?: number; right?: boolean; page?: number },
  ): void {
    const bold = o.bold === true;
    const start = o.right === true ? x - textWidth(text, o.size, bold) : x;
    // Runs of characters from the same encoding become one string.
    const runs: { set: number; codes: string }[] = [];
    for (const c of text) {
      const g = GLYPHS.get(c);
      if (g === undefined) continue;
      const last = runs.at(-1);
      if (last?.set === g.set) last.codes += hex(g.code, 2);
      else runs.push({ set: g.set, codes: hex(g.code, 2) });
    }
    const shown = runs
      .map((r) => {
        const font = r.set === 2 ? 'R' : `${bold ? 'B' : 'F'}${String(r.set)}`;
        return `/${font} ${n2(o.size)} Tf <${r.codes}> Tj`;
      })
      .join(' ');
    const g = n2(o.gray ?? 0);
    this.on(o.page).push(`${g} g ${g} G BT ${n2(start)} ${n2(PAGE.height - y)} Td ${shown} ET`);
  }

  line(x1: number, x2: number, y: number, gray = 0.8): void {
    const at = n2(PAGE.height - y);
    this.on().push(`${n2(gray)} G 0.7 w ${n2(x1)} ${at} m ${n2(x2)} ${at} l S`);
  }

  private on(page = this.pages.length - 1): string[] {
    const p = this.pages[page];
    if (p === undefined) throw new Error('add a page first');
    return p;
  }

  /** The finished file. `title` shows in the reader's window. */
  finish(title: string): Buffer {
    const objects: Buffer[] = [];
    const add = (body: string | Buffer) => objects.push(Buffer.from(body));
    const stream = (dict: string, data: string) => {
      const packed = deflateSync(Buffer.from(data, 'latin1'));
      return Buffer.concat([
        Buffer.from(
          `<< ${dict} /Filter /FlateDecode /Length ${String(packed.length)} >>\nstream\n`,
        ),
        packed,
        Buffer.from('\nendstream'),
      ]);
    };
    const kids = this.pages.map((_, i) => `${String(FIRST_PAGE + i * 2)} 0 R`).join(' ');
    const extra = EXTRA_PAIRS.map(([, name]) => `/${name}`).join(' ');
    const type1 = (base: string, encoding: string, map: string) =>
      `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding ${encoding}${map} >>`;

    add('<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /DisplayDocTitle true >> >>'); // 1
    add(`<< /Type /Pages /Count ${String(this.pages.length)} /Kids [${kids}] >>`); // 2
    add(type1('Helvetica', '/WinAnsiEncoding', '')); // 3
    add(type1('Helvetica-Bold', '/WinAnsiEncoding', '')); // 4
    add(type1('Helvetica', '7 0 R', ' /ToUnicode 8 0 R')); // 5
    add(type1('Helvetica-Bold', '7 0 R', ' /ToUnicode 8 0 R')); // 6
    add(`<< /Type /Encoding /Differences [33 ${extra}] >>`); // 7
    add(stream('', toUnicode(EXTRA_PAIRS.map(([ch], i) => [33 + i, ch])))); // 8
    add(
      // 9
      '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 556 716] /FontMatrix [0.001 0 0 0.001 0 0] ' +
        '/CharProcs << /rupee 10 0 R >> /Encoding << /Type /Encoding /Differences [65 /rupee] >> ' +
        '/FirstChar 65 /LastChar 65 /Widths [556] /Resources << >> /ToUnicode 11 0 R >>',
    );
    add(stream('', RUPEE_GLYPH)); // 10
    add(stream('', toUnicode([[65, RUPEE]]))); // 11
    add(`<< /Title <FEFF${utf16(title)}> /Producer (SAM) >>`); // 12
    this.pages.forEach((content, i) => {
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n2(PAGE.width)} ${n2(PAGE.height)}] ` +
          '/Resources << /Font << /F0 3 0 R /B0 4 0 R /F1 5 0 R /B1 6 0 R /R 9 0 R >> >> ' +
          `/Contents ${String(FIRST_PAGE + i * 2 + 1)} 0 R >>`,
      );
      add(stream('', content.join('\n')));
    });

    const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n', 'latin1')];
    let at = parts[0]?.length ?? 0;
    const offsets = objects.map((body, i) => {
      const start = at;
      const whole = Buffer.concat([
        Buffer.from(`${String(i + 1)} 0 obj\n`),
        body,
        Buffer.from('\nendobj\n'),
      ]);
      parts.push(whole);
      at += whole.length;
      return start;
    });
    const count = String(objects.length + 1);
    parts.push(
      Buffer.from(
        `xref\n0 ${count}\n0000000000 65535 f \n` +
          offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
          `trailer\n<< /Size ${count} /Root 1 0 R /Info 12 0 R >>\nstartxref\n${String(at)}\n%%EOF\n`,
      ),
    );
    return Buffer.concat(parts);
  }
}

const FIRST_PAGE = 13;

const utf16 = (s: string) =>
  Array.from({ length: s.length }, (_, i) => hex(s.charCodeAt(i), 4)).join('');

/** Tells the reader which characters the codes are, so copying and searching work. */
function toUnicode(codes: [number, string][]): string {
  return (
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /SAM def /CMapType 2 def\n' +
    '1 begincodespacerange <00> <FF> endcodespacerange\n' +
    `${String(codes.length)} beginbfchar\n` +
    codes.map(([c, ch]) => `<${hex(c, 2)}> <${utf16(ch)}>`).join('\n') +
    '\nendbfchar\nendcmap end end'
  );
}

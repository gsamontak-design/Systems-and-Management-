import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SamError } from '../errors.js';

/**
 * PDFs in scripts the built-in PDF font doesn't have (Greek, Cyrillic, Arabic, Hebrew, Bengali,
 * Chinese...). macOS already has the fonts and knows how to join and order the letters, so it
 * draws the page: a short script given to macOS's own `osascript`, which needs no permission and
 * opens no window. The text goes in, and the file comes out, through pipes; nothing is written
 * to disk. macOS puts the letters used (not the whole fonts) into the PDF.
 */
export interface Measure {
  text: string;
  size: number;
  bold: boolean;
  /** Break into lines that fit this width; null only measures. */
  width: number | null;
}
export interface Measured {
  lines: string[];
  width: number;
  /** Characters no font on this computer has. */
  missing: string;
}
export type Drawing =
  | {
      text: string;
      x: number;
      y: number;
      size: number;
      bold: boolean;
      gray: number;
      right: boolean;
    }
  | { path: [number, number][]; gray: number; thick: number };

const SCRIPT = `
ObjC.import('AppKit'); ObjC.import('CoreText'); ObjC.import('CoreGraphics');
[['CTLineCreateWithAttributedString','@',['@']],
 ['CTLineGetTypographicBounds','double',['@','void*','void*','void*']],
 ['CTLineGetGlyphRuns','@',['@']], ['CTRunGetAttributes','@',['@']],
 ['CTLineDraw','void',['@','@']],
 ['CTTypesetterCreateWithAttributedString','@',['@']],
 ['CTTypesetterSuggestLineBreak','long',['@','long','double']],
 ['CGDataConsumerCreateWithCFData','@',['@']],
 ['CGPDFContextCreate','@',['@','void*','@']],
 ['CGPDFContextBeginPage','void',['@','@']], ['CGPDFContextEndPage','void',['@']],
 ['CGPDFContextClose','void',['@']],
 ['CGContextSetTextPosition','void',['@','double','double']],
 ['CGContextSetGrayFillColor','void',['@','double','double']],
 ['CGContextSetGrayStrokeColor','void',['@','double','double']],
 ['CGContextSetLineWidth','void',['@','double']],
 ['CGContextMoveToPoint','void',['@','double','double']],
 ['CGContextAddLineToPoint','void',['@','double','double']],
 ['CGContextStrokePath','void',['@']]
].forEach(function (f) { ObjC.bindFunction(f[0], [f[1], f[2]]); });
function styled(o) {
  var a = $.NSMutableAttributedString.alloc.init;
  a.replaceCharactersInRangeWithString($.NSMakeRange(0, 0), o.text);
  var all = $.NSMakeRange(0, a.length);
  a.addAttributeValueRange('NSFont', $.NSFont.fontWithNameSize(o.bold ? 'Helvetica-Bold' : 'Helvetica', o.size), all);
  a.addAttributeValueRange('CTForegroundColorFromContext', true, all);
  return a;
}
function widthOf(line) { return $.CTLineGetTypographicBounds(line, null, null, null); }
function missing(text) {
  var out = '';
  Array.from(new Set(Array.from(text))).forEach(function (c) {
    if (/[\\s\\p{M}\\p{Cf}]/u.test(c)) return;
    var runs = $.CTLineGetGlyphRuns($.CTLineCreateWithAttributedString(styled({ text: c, size: 9 })));
    for (var i = 0; i < runs.count; i++) {
      var font = $.CTRunGetAttributes(runs.objectAtIndex(i)).objectForKey('NSFont');
      if (/LastResort/.test(ObjC.unwrap(font.fontName))) { out += c; return; }
    }
  });
  return out;
}
function measure(o) {
  var a = styled(o), lines = [];
  if (o.width === null) lines = [o.text];
  else {
    var setter = $.CTTypesetterCreateWithAttributedString(a), at = 0;
    while (at < o.text.length) {
      var n = Math.max(1, Number($.CTTypesetterSuggestLineBreak(setter, at, o.width)));
      lines.push(o.text.slice(at, at + n).trim());
      at += n;
    }
  }
  return { lines: lines, width: widthOf($.CTLineCreateWithAttributedString(a)), missing: missing(o.text) };
}
function draw(job) {
  var data = $.NSMutableData.alloc.init;
  var cg = $.CGPDFContextCreate($.CGDataConsumerCreateWithCFData(data), null,
    $({ kCGPDFContextTitle: job.title, kCGPDFContextCreator: 'SAM' }));
  var box = $.NSMutableData.alloc.init;
  box.appendData($.NSData.alloc.initWithBase64EncodedStringOptions(job.box, 0));
  job.pages.forEach(function (page) {
    $.CGPDFContextBeginPage(cg, $({ MediaBox: box }));
    page.forEach(function (o) {
      if (o.path) {
        $.CGContextSetGrayStrokeColor(cg, o.gray, 1);
        $.CGContextSetLineWidth(cg, o.thick);
        o.path.forEach(function (p, i) {
          (i === 0 ? $.CGContextMoveToPoint : $.CGContextAddLineToPoint)(cg, p[0], job.height - p[1]);
        });
        $.CGContextStrokePath(cg);
        return;
      }
      var line = $.CTLineCreateWithAttributedString(styled(o));
      $.CGContextSetGrayFillColor(cg, o.gray, 1);
      $.CGContextSetTextPosition(cg, o.right ? o.x - widthOf(line) : o.x, job.height - o.y);
      $.CTLineDraw(line, cg);
    });
    $.CGPDFContextEndPage(cg);
  });
  $.CGPDFContextClose(cg);
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}
function run() {
  var input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  var job = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, 4)));
  return JSON.stringify(job.measure ? job.measure.map(measure) : draw(job));
}`;

/** Whether this computer can draw letters the built-in PDF font doesn't have. */
export const macCanDraw = (): boolean => process.platform === 'darwin';

/**
 * Runs a script with `input` on its standard input. It comes from a file, already deleted when
 * the script starts: through a pipe, macOS now and then never says that the input has ended.
 */
export function osascript(script: string, input: string | Buffer) {
  const dir = mkdtempSync(join(tmpdir(), 'sam-pdf-'));
  let file: number;
  try {
    const path = join(dir, 'input');
    writeFileSync(path, input, { mode: 0o600 });
    file = openSync(path, 'r');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    return spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
      stdio: [file, 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    closeSync(file);
  }
}

// shortcut: SAM waits while macOS draws (about 0.1 s a page); make it async if files get long.
function ask(job: unknown): unknown {
  const r = osascript(SCRIPT, JSON.stringify(job));
  if (r.status !== 0) {
    throw new SamError('CONFLICT', 'macOS could not draw this PDF. Please try again.', {
      cause: r.error ?? new Error(r.stderr),
    });
  }
  return JSON.parse(r.stdout);
}

export const macMeasure = (measure: Measure[]) => ask({ measure }) as Measured[];

/** Draws the pages (y counts down from the top) and gives the finished file. */
export function macDraw(
  pages: Drawing[][],
  title: string,
  size: { width: number; height: number },
): Buffer {
  const box = Buffer.from(new Float64Array([0, 0, size.width, size.height]).buffer);
  const out = ask({ pages, title, height: size.height, box: box.toString('base64') });
  return Buffer.from(out as string, 'base64');
}

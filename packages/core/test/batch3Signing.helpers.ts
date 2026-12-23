import { inflateSync } from 'node:zlib';
import { osascript } from '../src/revenue/macPdf.js';

/** Runs something as on a computer without macOS's own drawing. */
export function withoutMac(run: () => void): void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    run();
  } finally {
    if (real !== undefined) Object.defineProperty(process, 'platform', real);
  }
}

/** Every page's drawing commands, with the plain text strings readable again. */
export function pagesOf(bytes: Buffer): string[] {
  const raw = bytes.toString('latin1');
  return [...raw.matchAll(/\/Contents (\d+) 0 R/g)].map((m) => {
    const at = raw.indexOf(`\n${m[1] ?? ''} 0 obj`);
    const start = raw.indexOf('stream\n', at) + 7;
    const size = Number(/\/Length (\d+)/.exec(raw.slice(at, start))?.[1]);
    const ops = inflateSync(bytes.subarray(start, start + size)).toString('latin1');
    return ops.replace(/<([0-9A-F]+)>/g, (_, h: string) =>
      Buffer.from(h, 'hex').toString('latin1'),
    );
  });
}

/**
 * The text macOS finds in a PDF when someone selects all of it, and its number of pages.
 * Elsewhere only SAM's own writer makes PDFs, so its drawing commands are read instead.
 */
export function readPdf(bytes: Buffer): { text: string; pages: number } {
  if (process.platform !== 'darwin') {
    const pages = pagesOf(bytes);
    const text = pages.flatMap((p) => [...p.matchAll(/Tf (.*?) Tj/g)].map((m) => m[1] ?? ''));
    return { text: text.join('\n'), pages: pages.length };
  }
  const script = `ObjC.import('Quartz');
    function run() {
      var d = $.PDFDocument.alloc.initWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile);
      return JSON.stringify({ text: ObjC.unwrap(d.string), pages: Number(d.pageCount) });
    }`;
  return JSON.parse(osascript(script, bytes).stdout) as { text: string; pages: number };
}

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

/** The text macOS finds in a PDF when someone selects all of it, and its number of pages. */
export function readPdf(bytes: Buffer): { text: string; pages: number } {
  const script = `ObjC.import('Quartz');
    function run() {
      var d = $.PDFDocument.alloc.initWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile);
      return JSON.stringify({ text: ObjC.unwrap(d.string), pages: Number(d.pageCount) });
    }`;
  return JSON.parse(osascript(script, bytes).stdout) as { text: string; pages: number };
}

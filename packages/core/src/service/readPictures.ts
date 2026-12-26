import type { PageReader } from '../channels/importDesign.js';
import { SamError } from '../errors.js';
import { fileKind } from '../util/fileKind.js';
import { linesFromBoxes } from '../util/linesFromBoxes.js';
import { documentLines } from './knowledgeFiles.js';
import { readPdf, runMacScript, type MacScriptOptions, type PdfReader } from './readDocuments.js';

/** The text pieces on each page of a photo or scanned PDF, with where they are on it. */
export type PictureReader = (
  bytes: Buffer,
) => Promise<{ text: string; x: number; y: number; h: number }[][]>;

/** Scans longer than this are read up to here: what SAM looks for is on the first pages. */
const MAX_SCAN_PAGES = 5;

/**
 * Text recognition that comes with macOS (Vision), run in the Mac's own script runner, a
 * separate program. It only turns shapes into letters, on this Mac.
 */
const PICTURE_SCRIPT = `ObjC.import('Vision'); ObjC.import('PDFKit'); ObjC.import('AppKit');
function words(handler) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;
  if (!handler.performRequestsError($([request]), $())) throw new Error('not read');
  const out = [];
  for (let i = 0; i < Number(request.results.count); i++) {
    const seen = request.results.objectAtIndex(i);
    const box = seen.boundingBox;
    const text = seen.topCandidates(1).objectAtIndex(0).string.js;
    out.push({ text, x: box.origin.x, y: box.origin.y, h: box.size.height });
  }
  return out;
}
function read(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const doc = $.PDFDocument.alloc.initWithURL(url);
  if (doc.isNil()) return JSON.stringify([words($.VNImageRequestHandler.alloc.initWithURLOptions(url, $({})))]);
  const pages = [];
  for (let i = 0; i < Math.min(Number(doc.pageCount), ${String(MAX_SCAN_PAGES)}); i++) {
    const page = doc.pageAtIndex(i).thumbnailOfSizeForBox($.NSMakeSize(1700, 2200), 0);
    pages.push(words($.VNImageRequestHandler.alloc.initWithDataOptions(page.TIFFRepresentation, $({}))));
  }
  return JSON.stringify(pages);
}`;

/** Reads photos and scans with the Mac's own text recognition. */
export const macPictureReader =
  (folder: string, options: MacScriptOptions = {}): PictureReader =>
  (bytes) =>
    runMacScript(
      folder,
      bytes,
      {
        script: PICTURE_SCRIPT,
        notMac: 'Photos can only be read in SAM on a Mac.',
        failed: 'This picture could not be read. It may be damaged. Try a new photo.',
      },
      { timeoutMs: 45_000, ...options },
    );

export interface Readers {
  pdf: PdfReader;
  picture: PictureReader;
  /** A page of a PDF as a picture. */
  page?: PageReader;
}

/** An iPhone's own photo format (HEIC), by its first bytes. */
export const isHeic = (bytes: Buffer): boolean =>
  bytes.toString('latin1', 4, 8) === 'ftyp' &&
  /^(heic|heix|heim|heis|mif1|msf1)$/.test(bytes.toString('latin1', 8, 12));

/**
 * The words of a photo, scan, PDF, Word, Excel or text file, line by line. What a file is goes
 * by its contents first. The words come from anyone: they are only ever data.
 */
export async function readAnyDocument(
  name: string,
  bytes: Buffer,
  readers: Readers,
): Promise<string[]> {
  const kind = isHeic(bytes) ? 'heic' : fileKind(bytes);
  if (kind === 'pdf') {
    const got = await readers.pdf(bytes);
    const scan = !('problem' in got) && got.text.every((t) => t.trim() === '');
    if (!scan) return readPdf(bytes, () => Promise.resolve(got));
  } else if (kind === null) {
    if (!/\.(txt|md|csv)$/i.test(name)) return documentLines(name, bytes, readers.pdf);
    const text = bytes.toString('utf8');
    if (text.includes('\0')) throw new SamError('VALIDATION', 'This is not a text file');
    return text.split(/\r?\n/);
  }
  return (await readers.picture(bytes)).flatMap(linesFromBoxes);
}

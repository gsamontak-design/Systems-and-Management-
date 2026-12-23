import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { runMacScript, type MacScriptOptions } from '../service/readDocuments.js';
import { productByCode, type Product } from './products.js';

/** The numbers of the barcodes in a photo. */
export type BarcodeReader = (photo: Buffer) => Promise<string[]>;

/** Barcode reading that comes with macOS (Vision), run on this Mac like the text reading is. */
const BARCODE_SCRIPT = `ObjC.import('Vision');
function read(argv) {
  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(argv[0]), $({}));
  const request = $.VNDetectBarcodesRequest.alloc.init;
  if (!handler.performRequestsError($([request]), $())) throw new Error('not read');
  const out = [];
  for (let i = 0; i < Number(request.results.count); i++) {
    const value = request.results.objectAtIndex(i).payloadStringValue;
    if (!value.isNil()) out.push(value.js);
  }
  return JSON.stringify(out);
}`;

export const macBarcodeReader =
  (folder: string, options: MacScriptOptions = {}): BarcodeReader =>
  (photo) =>
    runMacScript(
      folder,
      photo,
      {
        script: BARCODE_SCRIPT,
        notMac: 'Barcodes in photos can only be read in SAM on a Mac. Type the number instead.',
        failed: 'This photo could not be read. Try a new one, or type the number.',
      },
      options,
    );

export interface Scanned {
  code: string;
  product: Product | null;
}

/** The product a photo shows: the first barcode in it that SAM knows, or else the first one. */
export async function scanPhoto(ctx: Ctx, photo: Buffer, read: BarcodeReader): Promise<Scanned> {
  const codes = (await read(photo)).map((c) => c.trim()).filter((c) => c !== '');
  const [first] = codes;
  if (first === undefined) {
    throw new SamError(
      'VALIDATION',
      'There is no barcode to see in this photo. Go closer, or type the number under the stripes.',
    );
  }
  for (const code of codes) {
    const product = productByCode(ctx, code);
    if (product !== null) return { code, product };
  }
  return { code: first, product: null };
}

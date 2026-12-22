import {
  createStockPlace,
  fileData,
  invoiceStockPlace,
  listStockPlaces,
  macBarcodeReader,
  moveStock,
  productByCode,
  scanPhoto,
  setInvoiceStockPlace,
  updateStockPlace,
} from '@sam/core';
import { as, checked, obj, optStr, str, workspaceOf, type Operation } from '../opkit.js';

/** The places stock is in, moving it between them, and finding a product by its barcode. */
export const stockPlaceOps: Record<string, Operation> = {
  stockPlaces: { permission: 'read', reads: true, run: (c) => listStockPlaces(c) },
  createStockPlace: { permission: 'write', run: (c, a) => createStockPlace(c, str(a, 'name')) },
  updateStockPlace: {
    permission: 'write',
    run: (c, a) => updateStockPlace(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  moveStock: { permission: 'write', run: (c, a) => moveStock(c, as(obj(a, 'move'))) },
  invoiceStockPlace: {
    permission: 'read',
    reads: true,
    run: (c, a) => invoiceStockPlace(c, str(a, 'id')),
  },
  setInvoiceStockPlace: {
    permission: 'write',
    run: (c, a) => setInvoiceStockPlace(c, str(a, 'id'), str(a, 'placeId')),
  },
  /** A typed or scanned `code`, or a photo of one as `data`. The photo is not kept. */
  findByBarcode: {
    permission: 'read',
    reads: true,
    run: (c, a, { options }) => {
      const code = optStr(a, 'code')?.trim();
      if (code !== undefined && code !== '') return { code, product: productByCode(c, code) };
      const photo = Buffer.from(checked(fileData, a.data, 'photo'), 'base64');
      const read =
        options.readBarcode ??
        macBarcodeReader(workspaceOf(options, 'Photos can only be read').path('data'));
      return scanPhoto(c, photo, read);
    },
  },
};

import { SamError } from '../errors.js';
import { parseCsv } from '../util/csv.js';
import { exportDate } from '../moves/exportDate.js';
import { shopCents, type ShopOrderIn } from './shop.js';

/**
 * The orders file an Etsy seller downloads in Shop Manager > Settings > Options > Download
 * data > Orders. Etsy gives other programs a key only for an app it has registered, so this file is the
 * way in. It has no email addresses, and buyers there have not agreed to marketing, so nobody
 * becomes a contact: the orders and their money are counted.
 */
export function etsyOrders(csv: string): ShopOrderIn[] {
  const [head = [], ...lines] = parseCsv(csv);
  const at = new Map(head.map((h, i) => [h.trim().toLowerCase(), i]));
  for (const needed of ['order id', 'sale date', 'order total', 'currency']) {
    if (!at.has(needed)) {
      throw new SamError(
        'VALIDATION',
        `This is not Etsy’s orders file: it has no “${needed}” column. In Etsy, choose the file called “Orders”.`,
      );
    }
  }
  return lines
    .filter((l) => l.some((c) => c.trim() !== ''))
    .map((cells, i) => {
      const cell = (name: string) => (cells[at.get(name) ?? -1] ?? '').trim();
      const bad = (what: string) =>
        new SamError('VALIDATION', `Line ${String(i + 2)} of the file has no ${what} SAM can read`);
      // Etsy writes 11/28/26.
      const day = exportDate(cell('sale date').replace(/\/(\d\d)$/, '/20$1'))?.slice(0, 10);
      if (day === undefined) throw bad('date');
      const externalId = cell('order id');
      if (externalId === '') throw bad('order number');
      const money = (name: string) => shopCents(cell(name).replaceAll(',', ''));
      const totalCents = money('order total');
      // Filled in once part of it, or all of it, was sent back.
      const left = cell('adjusted order total');
      return {
        externalId,
        number: `#${externalId}`,
        person: null,
        currency: cell('currency'),
        totalCents,
        paidCents: totalCents,
        refundedCents: left === '' ? 0 : Math.max(0, totalCents - money('adjusted order total')),
        cancelled: false,
        items: [{ name: 'Etsy order', quantity: Number(cell('number of items')) || 1 }],
        orderedAt: `${day}T12:00:00.000Z`,
        paidAt: `${day}T12:00:00.000Z`,
      };
    });
}

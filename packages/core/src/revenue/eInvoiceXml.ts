import type { Invoice } from './invoices.js';

/**
 * An invoice as a file that bookkeeping programs read: the European standard EN 16931, written
 * in UBL 2.1. Only makes the text; eInvoice.ts holds the details and says what is missing.
 */
export interface EInvoiceParty {
  name: string;
  /** With the country's letters, e.g. DE123456789. */
  vatId: string | null;
  /** The number in the company register. */
  registrationId: string | null;
  street: string;
  city: string;
  postcode: string;
  /** Two letters, e.g. DE. */
  country: string;
}
export interface EInvoiceInput {
  invoice: Pick<
    Invoice,
    'number' | 'issueDate' | 'dueDate' | 'currency' | 'notes' | 'lines' | 'totalCents' | 'paidCents'
  >;
  label: string;
  seller: EInvoiceParty;
  buyer: EInvoiceParty;
  /** What the buyer asked to have on their invoices. */
  reference: string | null;
  iban: string | null;
  /** Why lines without VAT have none. */
  noVat: { category: NoVat; reason: string | null };
}

/** Why a line has no VAT, in the standard's own codes. */
export const NO_VAT = {
  Z: 'Taxed at 0%',
  E: 'Exempt from VAT',
  AE: 'The buyer pays the VAT (reverse charge)',
  G: 'Export outside the EU',
  O: 'Not subject to VAT',
} as const;
export type NoVat = keyof typeof NO_VAT;

const escape = (s: string) =>
  s
    // Signs that may not be in such a file at all: control signs and broken halves of letters.
    .replace(/(?![\t\n\r])[\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const amount = (cents: number) => (cents / 100).toFixed(2);
const plain = (n: number) => n.toFixed(6).replace(/\.?0+$/, '');

export interface EInvoiceTotals {
  net: number;
  groups: { category: 'S' | NoVat; rateBp: number; net: number; tax: number }[];
  tax: number;
  paid: number;
  /** Cents between VAT added up by line (as printed) and by rate (as the standard wants). */
  rounding: number;
  due: number;
}

/** The totals the standard's way: VAT once for each rate, over everything at that rate. */
export function eInvoiceTotals(invoice: EInvoiceInput['invoice'], noVat: NoVat): EInvoiceTotals {
  const net = new Map<number, number>();
  for (const l of invoice.lines) net.set(l.taxRateBp, (net.get(l.taxRateBp) ?? 0) + l.netCents);
  const groups = [...net]
    .sort(([a], [b]) => b - a)
    .map(([rateBp, sum]) => ({
      category: rateBp > 0 ? ('S' as const) : noVat,
      rateBp,
      net: sum,
      tax: Math.round((sum * rateBp) / 10_000),
    }));
  const sum = (of: (g: (typeof groups)[number]) => number) => groups.reduce((n, g) => n + of(g), 0);
  const total = sum((g) => g.net) + sum((g) => g.tax);
  const paid = Math.min(invoice.paidCents, Math.max(invoice.totalCents, 0));
  return {
    net: sum((g) => g.net),
    groups,
    tax: sum((g) => g.tax),
    paid,
    rounding: invoice.totalCents - total,
    due: invoice.totalCents - paid,
  };
}

export function eInvoiceXml(input: EInvoiceInput): string {
  const { invoice, seller, buyer, noVat } = input;
  const t = eInvoiceTotals(invoice, noVat.category);
  const el = (name: string, value: string, attributes = '') =>
    `<cbc:${name}${attributes}>${escape(value)}</cbc:${name}>`;
  const opt = (name: string, value: string | null | undefined) =>
    value === null || value === undefined || value === '' ? '' : el(name, value);
  const box = (name: string, ...inner: string[]) => `<cac:${name}>${inner.join('')}</cac:${name}>`;
  const money = (name: string, cents: number) =>
    el(name, amount(cents), ` currencyID="${escape(invoice.currency)}"`);
  const vat = box('TaxScheme', el('ID', 'VAT'));
  // "Not subject to VAT" has no rate at all, and the VAT numbers stay out.
  const outside = t.groups.some((g) => g.category === 'O');
  const rate = (g: { category: string; rateBp: number }) =>
    g.category === 'O' ? '' : el('Percent', plain(g.rateBp / 100));

  const party = (role: string, p: EInvoiceParty) =>
    box(
      role,
      box(
        'Party',
        box('PartyName', el('Name', p.name)),
        box(
          'PostalAddress',
          opt('StreetName', p.street),
          opt('CityName', p.city),
          opt('PostalZone', p.postcode),
          box('Country', el('IdentificationCode', p.country)),
        ),
        p.vatId === null || outside ? '' : box('PartyTaxScheme', el('CompanyID', p.vatId), vat),
        box('PartyLegalEntity', el('RegistrationName', p.name), opt('CompanyID', p.registrationId)),
      ),
    );

  const lines = invoice.lines.map((l, i) => {
    const off = Math.round(l.quantity * l.unitPriceCents) - l.netCents;
    const category = l.taxRateBp > 0 ? 'S' : noVat.category;
    return box(
      'InvoiceLine',
      el('ID', String(i + 1)),
      // C62 is "one", for anything counted.
      el('InvoicedQuantity', plain(l.quantity), ' unitCode="C62"'),
      money('LineExtensionAmount', l.netCents),
      off === 0
        ? ''
        : box(
            'AllowanceCharge',
            el('ChargeIndicator', 'false'),
            el('AllowanceChargeReason', 'Discount'),
            money('Amount', off),
          ),
      box(
        'Item',
        opt('Description', l.description),
        el('Name', l.name),
        box(
          'ClassifiedTaxCategory',
          el('ID', category),
          rate({ category, rateBp: l.taxRateBp }),
          vat,
        ),
      ),
      box('Price', money('PriceAmount', l.unitPriceCents)),
    );
  });

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" ` +
    `xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" ` +
    `xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">` +
    [
      el('CustomizationID', 'urn:cen.eu:en16931:2017'),
      el('ID', input.label),
      opt('IssueDate', invoice.issueDate),
      opt('DueDate', invoice.dueDate),
      el('InvoiceTypeCode', '380'),
      opt('Note', invoice.notes),
      el('DocumentCurrencyCode', invoice.currency),
      opt('BuyerReference', input.reference),
      party('AccountingSupplierParty', seller),
      party('AccountingCustomerParty', buyer),
      input.iban === null
        ? ''
        : box(
            'PaymentMeans',
            // 58 is a transfer within SEPA, which is in euros; 30 any other bank transfer.
            el('PaymentMeansCode', invoice.currency === 'EUR' ? '58' : '30'),
            el('PaymentID', input.label),
            box('PayeeFinancialAccount', el('ID', input.iban)),
          ),
      box(
        'TaxTotal',
        money('TaxAmount', t.tax),
        ...t.groups.map((g) =>
          box(
            'TaxSubtotal',
            money('TaxableAmount', g.net),
            money('TaxAmount', g.tax),
            box(
              'TaxCategory',
              el('ID', g.category),
              rate(g),
              g.category === 'S' || g.category === 'Z'
                ? ''
                : el('TaxExemptionReason', noVat.reason ?? NO_VAT[g.category]),
              vat,
            ),
          ),
        ),
      ),
      box(
        'LegalMonetaryTotal',
        money('LineExtensionAmount', t.net),
        money('TaxExclusiveAmount', t.net),
        money('TaxInclusiveAmount', t.net + t.tax),
        t.paid === 0 ? '' : money('PrepaidAmount', t.paid),
        t.rounding === 0 ? '' : money('PayableRoundingAmount', t.rounding),
        money('PayableAmount', t.due),
      ),
      ...lines,
    ].join('') +
    `</Invoice>\n`
  );
}

import { z } from 'zod';
import { getCompany } from '../crm/companies.js';
import { getContact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { getSettings } from '../settings/settings.js';
import { isIban } from '../util/isIban.js';
import {
  eInvoiceTotals,
  eInvoiceXml,
  NO_VAT,
  type EInvoiceParty,
  type NoVat,
} from './eInvoiceXml.js';
import { getPayDetails } from './payDetails.js';
import { getInvoice, invoiceLabel, type Invoice } from './invoices.js';

/**
 * E-invoices: the details such a file needs beyond an ordinary invoice, and what is missing.
 * The file is saved on this computer and nothing more: SAM sends it to no government system or
 * network, and some countries want a format of their own.
 */
const KEY = 'e_invoice_seller';

const optional = (s: z.ZodType<string, string>) =>
  z
    .string()
    .trim()
    .transform((t) => (t === '' ? null : t))
    .pipe(s.nullable())
    .nullable()
    .optional();
const line = (max: number) => z.string().trim().min(1).max(max);
const partyFields = {
  name: line(200),
  vatId: z
    .string()
    .transform((t) => t.replace(/[\s.-]/g, '').toUpperCase())
    .transform((t) => (t === '' ? null : t))
    .pipe(
      z
        .string()
        .regex(/^[A-Z]{2}[A-Z0-9]{2,13}$/, 'needs its country first, like DE123456789')
        .nullable(),
    )
    .nullable()
    .optional(),
  registrationId: optional(z.string().max(50)),
  street: line(200),
  city: line(100),
  postcode: line(20),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'is two letters, like DE or IE'),
};
const sellerSchema = z
  .object({
    ...partyFields,
    iban: z
      .string()
      .transform((t) => t.replace(/\s/g, '').toUpperCase())
      .transform((t) => (t === '' ? null : t))
      .refine((t) => t === null || isIban(t), 'is not a right account number (IBAN)')
      .nullable()
      .optional(),
  })
  .strict();
const buyerSchema = z.object({ ...partyFields, reference: optional(z.string().max(200)) }).strict();

export type EInvoiceSeller = EInvoiceParty & { iban: string | null };
export type EInvoiceBuyer = EInvoiceParty & { reference: string | null };

export function getEInvoiceSeller(ctx: Ctx): EInvoiceSeller | null {
  const saved = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(KEY);
  return typeof saved === 'string' ? (JSON.parse(saved) as EInvoiceSeller) : null;
}

export function saveEInvoiceSeller(ctx: Ctx, input: z.input<typeof sellerSchema>): EInvoiceSeller {
  const v = parseInput(sellerSchema, input, 'your details');
  const seller: EInvoiceSeller = {
    ...v,
    vatId: v.vatId ?? null,
    registrationId: v.registrationId ?? null,
    iban: v.iban ?? null,
  };
  // The account can't be swapped here without the password that Ways to pay asks for.
  const ours = getPayDetails(ctx).banks.flatMap((b) => b.iban ?? []);
  const before = getEInvoiceSeller(ctx)?.iban ?? null;
  if (before !== null) ours.push(before);
  if (seller.iban !== null && ours.length > 0 && !ours.includes(seller.iban)) {
    throw new SamError(
      'CONFLICT',
      'This is another bank account than the one you use now. Change it under Money > Ways to pay first: that asks for your password.',
    );
  }
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(seller));
  return seller;
}

/** Whose details they are: the company on the invoice, or else the person. */
function owner(invoice: Invoice): { column: 'company_id' | 'contact_id'; id: string } {
  if (invoice.companyId !== null) return { column: 'company_id', id: invoice.companyId };
  if (invoice.contactId !== null) return { column: 'contact_id', id: invoice.contactId };
  throw new SamError('CONFLICT', 'This invoice has no customer');
}

function getBuyer(ctx: Ctx, invoice: Invoice): EInvoiceBuyer | null {
  const { column, id } = owner(invoice);
  // After joining two records there can be two; the newest counts.
  const row = ctx.db
    .prepare(
      `SELECT name, vat_id AS vatId, registration_id AS registrationId, street, city, postcode, country, reference
       FROM e_invoice_buyers WHERE ${column} = ? ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .get(id) as EInvoiceBuyer | undefined;
  return row ?? null;
}

/** Saves the customer's details, for this and every later invoice of theirs. */
export function saveEInvoiceBuyer(
  ctx: Ctx,
  invoiceId: string,
  input: z.input<typeof buyerSchema>,
): EInvoiceBuyer {
  const v = parseInput(buyerSchema, input, 'customer details');
  const invoice = getInvoice(ctx, invoiceId);
  const buyer: EInvoiceBuyer = {
    ...v,
    vatId: v.vatId ?? null,
    registrationId: v.registrationId ?? null,
    reference: v.reference ?? null,
  };
  const { column, id } = owner(invoice);
  ctx.db.transaction(() => {
    ctx.db.prepare(`DELETE FROM e_invoice_buyers WHERE ${column} = ?`).run(id);
    ctx.db
      .prepare(
        `INSERT INTO e_invoice_buyers (id, ${column}, name, vat_id, registration_id, street, city, postcode, country, reference, updated_at)
         VALUES (@key, @owner, @name, @vatId, @registrationId, @street, @city, @postcode, @country, @reference, @now)`,
      )
      .run({ ...buyer, key: ctx.newId(), owner: id, now: timestamp(ctx) });
  })();
  return buyer;
}

export interface EInvoiceView {
  seller: EInvoiceSeller | null;
  buyer: EInvoiceBuyer | null;
  /** Names to start the forms with. */
  names: { seller: string; buyer: string };
  /** Some lines have no VAT, so the file must say why. */
  needsReason: boolean;
  /** Cents the file shows as rounding, as it adds up VAT by rate and not by line. */
  rounding: number;
  /** Why this invoice can't become a file now, whatever the details. */
  refused: string | null;
}

export function eInvoiceView(ctx: Ctx, invoiceId: string): EInvoiceView {
  const inv = getInvoice(ctx, invoiceId);
  const { column, id } = owner(inv);
  let buyer: string;
  if (column === 'company_id') buyer = getCompany(ctx, id).name;
  else {
    const c = getContact(ctx, id);
    buyer = [c.firstName, c.lastName].filter((n) => n !== null).join(' ');
  }
  return {
    seller: getEInvoiceSeller(ctx),
    buyer: getBuyer(ctx, inv),
    names: { seller: getSettings(ctx)?.businessName ?? '', buyer },
    needsReason: inv.lines.some((l) => l.taxRateBp === 0),
    rounding: eInvoiceTotals(inv, 'Z').rounding,
    refused: refusal(inv),
  };
}

function refusal(inv: Invoice): string | null {
  if (inv.status === 'draft' || inv.issueDate === null) return 'Issue the invoice first.';
  if (inv.status === 'void') return 'This invoice was voided.';
  return null;
}

const askSchema = z
  .object({
    /** Why the lines without VAT have none; needed when there are any. */
    noVat: z.enum(Object.keys(NO_VAT) as [NoVat, ...NoVat[]]).optional(),
    /** In the words of the law, for exempt sales. */
    reason: optional(z.string().max(300)),
  })
  .strict();

/** The file, or a plain error that says what is missing. */
export function eInvoice(
  ctx: Ctx,
  invoiceId: string,
  input: z.input<typeof askSchema> = {},
): { name: string; text: string } {
  const v = parseInput(askSchema, input, 'e-invoice');
  const { seller, buyer, needsReason, refused } = eInvoiceView(ctx, invoiceId);
  const invoice = getInvoice(ctx, invoiceId);
  const need = (ok: boolean, says: string) => {
    if (!ok) throw new SamError('CONFLICT', says);
  };
  if (refused !== null) throw new SamError('CONFLICT', refused);
  if (seller === null) throw new SamError('CONFLICT', 'Fill in your own details first.');
  if (buyer === null) throw new SamError('CONFLICT', 'Fill in the customer’s details first.');
  need(!needsReason || v.noVat !== undefined, 'Some lines have no VAT. Say why.');
  const noVat = v.noVat ?? 'Z';
  const outside = needsReason && noVat === 'O';
  if (outside) {
    need(
      invoice.lines.every((l) => l.taxRateBp === 0),
      'An invoice that is not subject to VAT can’t have lines with VAT.',
    );
    need(
      seller.registrationId !== null,
      'Without VAT, your company registration number is needed.',
    );
  } else {
    need(seller.vatId !== null, 'Your VAT number is needed.');
  }
  if (needsReason && noVat === 'AE') {
    need(buyer.vatId !== null, 'For reverse charge, the customer’s VAT number is needed.');
  }
  const label = invoiceLabel(invoice);
  return {
    name: `${label}.xml`,
    text: eInvoiceXml({
      invoice,
      label,
      seller,
      buyer,
      reference: buyer.reference,
      iban: seller.iban,
      noVat: { category: noVat, reason: v.reason ?? null },
    }),
  };
}

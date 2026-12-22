import { SamError } from '../errors.js';
import { getCompany } from '../crm/companies.js';
import { getContact, type Contact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { listDeals } from '../crm/deals.js';
import { invoiceLabel, listInvoices } from '../revenue/invoices.js';
import { defaultCurrency, formatMoney, toCents } from '../revenue/money.js';
import { customerPrice } from '../revenue/priceLists.js';
import { listProducts, type Product } from '../revenue/products.js';
import { listQuotes, quoteLabel } from '../revenue/quotes.js';
import { searchArticles } from '../service/knowledge.js';
import { searchFiles } from '../service/knowledgeFiles.js';
import { getSettings } from '../settings/settings.js';
import { sentences } from '../util/sentences.js';
import { businessFacts } from './guard.js';
import { findProduct, resolveContact } from './tools.js';

/**
 * Where the claims in something the AI wrote come from, for the person who approves it. A
 * claim is a sentence with an amount, a number, a date or an address in it, or one that
 * promises something. Each is looked up in the business's own records by plain rules (never
 * by asking the AI, which would vouch for itself); one that nothing backs up is marked. The
 * customer never sees any of this.
 */
export interface ProofSource {
  label: string;
  screen:
    'products' | 'settings' | 'contacts' | 'companies' | 'quotes' | 'money' | 'deals' | 'help';
  /** The record on that screen, when it has a page of its own. */
  id?: string;
}

export interface Claim {
  text: string;
  /** Empty when nothing in SAM backs it up. */
  sources: ProofSource[];
}

interface Source extends ProofSource {
  text: string;
}

const PROMISE =
  /\b(?:free|guarantee[ds]?|refund(?:s|ed)?|warranty|always|never|includ(?:es?|ed|ing)|discount|deliver(?:y|s|ed)?|in stock|available|open(?:ing)?|cheapest|best|fastest|certified|insured|award|no (?:fee|charge|cost|contract)s?|at no cost)\b/i;
const NUMBERS =
  /([£$€₹¥])?\s?(\d[\d,]*(?:\.\d+)?)\s?(%|percent\b|pounds\b|dollars\b|euros\b|(?:GBP|USD|EUR|[A-Z]{3})\b)?/g;
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>()"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
const COMMON = new Set(
  `about after also been before every from have here into just know like more need please some
   that thanks them then there these they this time very want we'll were what when will with
   would your yours you're our and the for are can you`.split(/\s+/),
);

/** "£1,200.00" is "m1200", "10%" is "p10", "3" is "n3": a price never backs up a percentage. */
function numbersIn(text: string): string[] {
  return [...text.replace(LINK, ' ').matchAll(NUMBERS)].map(([, symbol, digits = '', unit]) => {
    const value = String(Number(digits.replaceAll(',', '')));
    if (unit === '%' || unit === 'percent') return `p${value}`;
    return symbol !== undefined || unit !== undefined ? `m${value}` : `n${value}`;
  });
}

const wordsIn = (text: string): Set<string> =>
  new Set(
    (text.toLowerCase().match(/\p{L}{3,}/gu) ?? [])
      .filter((w) => !COMMON.has(w))
      // Roughly the stem, so "refunds" finds "refund".
      .map((w) => w.replace(/(?:ing|ed|es|s)$/, '')),
  );

const longDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

function recordsAbout(ctx: Ctx, contact: Contact): Source[] {
  const name = [contact.firstName, contact.lastName].filter((x) => x !== null).join(' ');
  const company = contact.companyId === null ? null : getCompany(ctx, contact.companyId);
  const lineNames = (lines: { name: string; quantity: number }[]) =>
    lines.map((l) => `${String(l.quantity)} ${l.name}`).join(', ');
  return [
    {
      label: name === '' ? (contact.email ?? 'Contact') : name,
      screen: 'contacts',
      id: contact.id,
      text: [
        name,
        contact.email,
        contact.phone,
        contact.postcode,
        contact.region,
        company?.name,
      ].join(' '),
    },
    ...listQuotes(ctx, { contactId: contact.id }).map((q): Source => ({
      label: `Quote ${quoteLabel(q)}`,
      screen: 'quotes',
      id: q.id,
      text: `quote ${quoteLabel(q)} ${q.title} ${formatMoney(q.totalCents, q.currency)} ${lineNames(q.lines)} valid until ${q.validUntil === null ? '' : longDate(q.validUntil)}`,
    })),
    ...listInvoices(ctx, { contactId: contact.id }).map((i): Source => ({
      label: `Invoice ${invoiceLabel(i)}`,
      screen: 'money',
      id: i.id,
      text: `invoice ${invoiceLabel(i)} total ${formatMoney(i.totalCents, i.currency)} owed owe unpaid balance ${formatMoney(i.balanceCents, i.currency)} ${lineNames(i.lines)} due ${i.dueDate === null ? '' : longDate(i.dueDate)}`,
    })),
    ...listDeals(ctx, { contactId: contact.id, limit: 20 }).items.map((d): Source => ({
      label: `Deal “${d.name}”`,
      screen: 'deals',
      id: d.id,
      text: `${d.name} ${d.amountCents === null ? '' : formatMoney(d.amountCents, d.currency)}`,
    })),
  ];
}

const productText = (p: Product) =>
  `${p.name} ${p.description ?? ''} price cost ${formatMoney(p.unitPriceCents, p.currency)}`;

function backs(claim: string, source: Source): boolean {
  const known = new Set(numbersIn(source.text));
  const numbers = numbersIn(claim);
  if (!numbers.every((n) => known.has(n))) return false;
  const links = claim.match(LINK) ?? [];
  const lower = source.text.toLowerCase();
  const plain = (l: string) => l.toLowerCase().replace(/^https?:\/\/|[.,!?/]+$/g, '');
  if (!links.every((l) => lower.includes(plain(l)))) return false;
  if (links.length > 0) return true;
  const words = wordsIn(claim);
  const has = wordsIn(source.text);
  const shared = [...words].filter((w) => has.has(w)).length;
  // A number needs a word that says what it is about; words alone need to say much the same.
  return numbers.length > 0 ? shared >= 1 : shared >= 2 && shared * 2 >= words.size;
}

/** The claims in a text, each with what in SAM backs it up. */
export function proveText(ctx: Ctx, text: string, contactId?: string): Claim[] {
  const claims = sentences(text.replace(/\{\{[^}]*\}\}/g, ' '))
    .filter((s) => /\d/.test(s) || PROMISE.test(s) || s.search(LINK) !== -1)
    .slice(0, 30);
  if (claims.length === 0) return [];
  const hours = getSettings(ctx)?.businessHours;
  const always: Source[] = [
    ...listProducts(ctx).map((p): Source => ({
      label: `Price list: ${p.name}`,
      screen: 'products',
      text: productText(p),
    })),
    {
      label: 'Your business details',
      screen: 'settings',
      text: `${businessFacts(ctx)} ${hours === undefined ? '' : `open opening hours from ${hours.start} to ${hours.end}`}`,
    },
    ...(contactId === undefined ? [] : recordsAbout(ctx, getContact(ctx, contactId))),
  ];
  return claims.map((claim) => ({
    text: claim,
    sources: [
      ...always,
      ...searchArticles(ctx, claim, { limit: 3 }).map(({ article: a }): Source => ({
        label: `Help article “${a.title}”`,
        screen: 'help',
        text: `${a.title} ${a.body}`,
      })),
      ...searchFiles(ctx, claim, 'team', 3).map((f): Source => ({
        label: `File “${f.file}”`,
        screen: 'help',
        text: f.text,
      })),
    ]
      .filter((s) => backs(claim, s))
      .slice(0, 3)
      .map(({ label, screen, id }) => ({ label, screen, ...(id === undefined ? {} : { id }) })),
  }));
}

function provePrice(ctx: Ctx, args: Record<string, unknown>, contact: Contact): Claim[] {
  const item = String(args.item);
  const product = findProduct(ctx, item);
  const currency = product?.currency ?? defaultCurrency(ctx);
  const given = typeof args.price === 'number' ? toCents(args.price) : null;
  const quantity = typeof args.quantity === 'number' ? args.quantity : 1;
  const usual =
    product === null
      ? null
      : customerPrice(ctx, product, quantity, currency, { contactId: contact.id }).unitPriceCents;
  const source: ProofSource[] =
    product === null ? [] : [{ label: `Price list: ${product.name}`, screen: 'products' }];
  const price = given ?? usual;
  const priced = price === null ? 'no price' : formatMoney(price, currency);
  return [
    { text: `What is sold: ${product?.name ?? item}`, sources: source },
    {
      text:
        usual !== null && given !== null && given !== usual
          ? `Price for one: ${priced} (your price is ${formatMoney(usual, currency)})`
          : `Price for one: ${priced}`,
      sources: usual !== null && price === usual ? source : [],
    },
  ];
}

/** The claims in a change the AI prepared: what a quote says, or the words of an email. */
export function proofOfChange(ctx: Ctx, tool: string, args: Record<string, unknown>): Claim[] {
  if (tool === 'create_quote' || tool === 'create_invoice') {
    let contact: Contact;
    try {
      contact = resolveContact(ctx, String(args.contact));
    } catch (error) {
      if (error instanceof SamError)
        return [{ text: `Customer: ${String(args.contact)}`, sources: [] }];
      throw error;
    }
    const name = [contact.firstName, contact.lastName].filter((x) => x !== null).join(' ');
    const label = name === '' ? (contact.email ?? 'Contact') : name;
    return [
      { text: `Customer: ${label}`, sources: [{ label, screen: 'contacts', id: contact.id }] },
      ...provePrice(ctx, args, contact),
    ];
  }
  const written = [args.subject, args.body, args.text].filter((x) => typeof x === 'string');
  return tool === 'draft_email' || tool === 'draft_social_post'
    ? proveText(ctx, written.join('\n'))
    : [];
}

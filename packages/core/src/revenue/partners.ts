import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { createTask } from '../crm/activities.js';
import { createCompany, listCompanies } from '../crm/companies.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { publicFetch, type PublicFetchDeps } from '../security/publicFetch.js';
import { openText, readSecret, saveSecret, sealText } from '../security/secretBox.js';
import { sha256 } from '../security/secrets.js';
import { getSettings } from '../settings/settings.js';
import { audit } from '../team/audit.js';
import { createBill, getBill, updateBill } from './bills.js';
import { businessToday } from './documents.js';
import { getInvoice, invoiceLabel } from './invoices.js';
import { formatMoney } from './money.js';
import { getOrder, listOrders, orderFromQuote, type SalesOrder } from './orders.js';
import { accountFor, getPayDetails } from './payDetails.js';
import { listProducts } from './products.js';
import {
  getPurchaseOrder,
  listPurchaseOrders,
  receivePurchaseOrder,
  type PurchaseOrder,
} from './purchaseOrders.js';
import { createQuote, decideQuote, getQuote } from './quotes.js';
import { createSupplier, getSupplier } from './suppliers.js';

/**
 * Orders, deliveries and bills from one SAM to another, with no typing. Two firms agree with a
 * code: one makes it, the other fills it in, and both have to say yes. From then on each SAM posts
 * what changed to the other's relay, sealed with a key only the two of them have. Nothing that
 * arrives does anything by itself but wait for a person: an order is a draft, an invoice is a bill
 * to pay, a delivery is a button to press.
 */
export type PartnerStatus = 'invited' | 'asked' | 'waiting' | 'active' | 'stopped';
export interface Partner {
  id: string;
  name: string;
  /** invited: the code is out. asked: they used it, we say yes. waiting: they have to say yes. */
  status: PartnerStatus;
  supplierId: string | null;
  companyId: string | null;
  /** Six digits both see, to read to each other by phone. */
  check: string | null;
  expiresAt: string | null;
  activeAt: string | null;
  stoppedAt: string | null;
  stoppedBy: 'us' | 'them' | null;
  /** Something could not be sent yet; it is tried again. */
  problem: string | null;
  createdAt: string;
}
interface Row extends Omit<Partner, 'check'> {
  url: string | null;
  theirHook: string | null;
  myHook: string;
  sentN: number;
  heardN: number;
  outbox: string;
}

const CODE_DAYS = 7;
const MAX_LINES = 200;
const PREFIX = 'sam1-';

const SELECT = `SELECT id, name, status, supplier_id AS supplierId, company_id AS companyId, url,
    their_hook AS theirHook, my_hook AS myHook, sent_n AS sentN, heard_n AS heardN, outbox, problem,
    expires_at AS expiresAt, active_at AS activeAt, stopped_at AS stoppedAt,
    stopped_by AS stoppedBy, created_at AS createdAt FROM partners`;
const secretName = (id: string) => `partner:${id}`;

function row(ctx: Ctx, id: string): Row {
  const r = ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id) as Row | undefined;
  if (r === undefined) throw notFound('Firm', id);
  return r;
}
function keyOf(ctx: Ctx, id: string): Buffer {
  const key = readSecret(ctx, secretName(id));
  if (key === null) {
    throw new SamError('CONFLICT', 'The key with this firm is gone. Connect them again.');
  }
  return Buffer.from(key, 'base64url');
}
function shown(ctx: Ctx, r: Row): Partner {
  const { url: _u, theirHook, myHook, sentN: _s, heardN: _h, outbox: _o, ...p } = r;
  // Both hooks are in it, so someone in between with the code gives two different numbers.
  const pair = theirHook === null ? null : [myHook, theirHook].sort().join('.');
  const check =
    pair === null || (p.status !== 'asked' && p.status !== 'waiting')
      ? null
      : String(parseInt(sha256(`${pair}.${keyOf(ctx, p.id).toString('hex')}`).slice(0, 8), 16))
          .slice(-6)
          .padStart(6, '0');
  return { ...p, check };
}
export const getFirm = (ctx: Ctx, id: string): Partner => shown(ctx, row(ctx, id));
export const listFirms = (ctx: Ctx): Partner[] =>
  (ctx.db.prepare(`${SELECT} ORDER BY created_at DESC, id DESC`).all() as Row[]).map((r) =>
    shown(ctx, r),
  );

/** The address the other SAM posts to, without the hook. */
function myUrl(ctx: Ctx): string {
  const relay = getRelayConnection(ctx);
  if (relay === null) {
    throw new SamError(
      'CONFLICT',
      'This needs your online relay, so that their SAM can reach yours',
    );
  }
  return relayPublicBaseUrl(relay);
}
const myName = (ctx: Ctx): string => {
  const name = getSettings(ctx)?.businessName;
  if (name === undefined) throw new SamError('CONFLICT', 'Add your business details first');
  return name;
};

const name = z.string().trim().min(1).max(200);
/** Who they are for us: a supplier we order from ("new" makes one), or only a customer. */
const about = {
  supplierId: z.string().min(1).nullable().default(null),
  companyId: z.string().min(1).nullable().default(null),
};
function supplierFor(ctx: Ctx, id: string | null, firm: string): string | null {
  return id === null
    ? null
    : id === 'new'
      ? createSupplier(ctx, { name: firm }).id
      : getSupplier(ctx, id).id;
}

const codeSchema = z
  .object({
    v: z.literal(1),
    name,
    url: z.url({ protocol: /^https$/ }).max(300),
    hook: z.string().regex(/^p[0-9a-f]{32}$/),
    key: z.string().length(43),
    until: z.iso.datetime(),
  })
  .strict();

function insert(
  ctx: Ctx,
  p: Pick<Row, 'name' | 'status' | 'supplierId' | 'companyId' | 'url' | 'theirHook' | 'expiresAt'>,
  key: string,
): Row {
  const id = ctx.newId();
  ctx.db
    .prepare(
      `INSERT INTO partners (id, name, status, supplier_id, company_id, url, their_hook, my_hook, expires_at, created_at)
       VALUES (@id, @name, @status, @supplierId, @companyId, @url, @theirHook, @myHook, @expiresAt, @at)`,
    )
    .run({ ...p, id, myHook: `p${randomBytes(16).toString('hex')}`, at: timestamp(ctx) });
  saveSecret(ctx, secretName(id), key);
  return row(ctx, id);
}

/** Makes the code to give to the other firm. It is shown once and works for a week. */
export function invitePartner(ctx: Ctx, input: unknown): { partner: Partner; code: string } {
  const v = parseInput(z.object({ name, ...about }).strict(), input, 'firm');
  const url = myUrl(ctx);
  const mine = myName(ctx);
  return ctx.db.transaction(() => {
    const key = randomBytes(32).toString('base64url');
    const until = new Date(ctx.now().getTime() + CODE_DAYS * 86_400_000).toISOString();
    const p = insert(
      ctx,
      {
        name: v.name,
        status: 'invited',
        supplierId: supplierFor(ctx, v.supplierId, v.name),
        companyId: v.companyId,
        url: null,
        theirHook: null,
        expiresAt: until,
      },
      key,
    );
    const code = { v: 1, name: mine, url, hook: p.myHook, key, until };
    audit(ctx, { action: 'partner.invited', summary: `Made a code to connect with ${v.name}` });
    return {
      partner: shown(ctx, p),
      code: PREFIX + Buffer.from(JSON.stringify(code)).toString('base64url'),
    };
  })();
}

/** Who a code is from, before anything is agreed. */
export function readPartnerCode(code: string): z.output<typeof codeSchema> {
  let raw: unknown = null;
  const at = code.indexOf(PREFIX);
  try {
    const body = code.slice(at + PREFIX.length).trim();
    if (at >= 0) raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    // Said below.
  }
  const read = codeSchema.safeParse(raw);
  if (!read.success) {
    throw new SamError('VALIDATION', 'This is not a code from SAM. Copy all of it, and try again.');
  }
  return read.data;
}

/** Says yes to another firm's code. They still have to say yes to us. */
export function joinPartner(ctx: Ctx, input: unknown): Partner {
  const v = parseInput(z.object({ code: z.string().max(5000), ...about }).strict(), input, 'code');
  const c = readPartnerCode(v.code);
  const url = myUrl(ctx);
  if (c.until < timestamp(ctx)) {
    throw new SamError('CONFLICT', 'This code is too old. Ask them for a new one.');
  }
  if (c.url === url) throw new SamError('VALIDATION', 'This is your own code. Send it to them.');
  if (ctx.db.prepare('SELECT 1 FROM partners WHERE their_hook = ?').get(c.hook) !== undefined) {
    throw new SamError('CONFLICT', 'You have used this code already');
  }
  return ctx.db.transaction(() => {
    const p = insert(
      ctx,
      {
        name: c.name,
        status: 'waiting',
        supplierId: supplierFor(ctx, v.supplierId, c.name),
        companyId: v.companyId,
        url: c.url,
        theirHook: c.hook,
        expiresAt: c.until,
      },
      c.key,
    );
    say(ctx, p.id, { kind: 'hello', name: myName(ctx), url, hook: p.myHook });
    audit(ctx, { action: 'partner.joined', summary: `Used the code of ${c.name}` });
    return getFirm(ctx, p.id);
  })();
}

function setStatus(ctx: Ctx, id: string, status: PartnerStatus, by: Partner['stoppedBy'] = null) {
  const at = timestamp(ctx);
  ctx.db
    .prepare(
      `UPDATE partners SET status = @status, expires_at = NULL,
         active_at = CASE WHEN @status = 'active' THEN @at ELSE active_at END,
         stopped_at = CASE WHEN @status = 'stopped' THEN @at END, stopped_by = @by WHERE id = @id`,
    )
    .run({ id, status, at, by });
}

/** Our yes, after they used our code. */
export function acceptPartner(ctx: Ctx, id: string): Partner {
  const p = row(ctx, id);
  if (p.status !== 'asked') throw new SamError('CONFLICT', 'There is nothing to say yes to');
  ctx.db.transaction(() => {
    setStatus(ctx, id, 'active');
    say(ctx, id, { kind: 'yes' });
    audit(ctx, { action: 'partner.accepted', summary: `Connected with ${p.name}` });
  })();
  return getFirm(ctx, id);
}

/** Ends it, whenever either side wants. What was exchanged stays. */
export function stopPartner(ctx: Ctx, id: string): Partner {
  const p = row(ctx, id);
  if (p.status === 'stopped') return shown(ctx, p);
  ctx.db.transaction(() => {
    setStatus(ctx, id, 'stopped', 'us');
    ctx.db.prepare("UPDATE partners SET outbox = '[]' WHERE id = ?").run(id);
    if (p.url !== null) say(ctx, id, { kind: 'stop' });
    audit(ctx, { action: 'partner.stopped', summary: `Stopped the connection with ${p.name}` });
  })();
  return getFirm(ctx, id);
}

/* ------------------------------------------------------------------ what is said */

const ref = z.string().min(1).max(64);
const cents = z.number().int().min(0).max(1e12);
const currency = z.string().regex(/^[A-Z]{3}$/);
const note = z.string().max(5000).nullable();
const quantity = z.number().min(0).max(1_000_000);
const message = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hello'),
    name,
    url: codeSchema.shape.url,
    hook: codeSchema.shape.hook,
  }),
  z.object({ kind: z.literal('yes') }),
  z.object({ kind: z.literal('stop') }),
  z.object({
    kind: z.literal('order'),
    ref,
    number: z.number().int(),
    currency,
    expectedOn: z.iso.date().nullable(),
    notes: note,
    lines: z
      .array(
        z.object({
          name,
          sku: z.string().max(64).nullable(),
          quantity: z.number().int().min(1).max(1_000_000),
          unitCents: cents,
        }),
      )
      .min(1)
      .max(MAX_LINES),
  }),
  z.object({ kind: z.literal('order_cancelled'), ref }),
  z.object({ kind: z.literal('answer'), ref, accepted: z.boolean() }),
  z.object({ kind: z.literal('sent'), ref, quantities: z.array(quantity).max(MAX_LINES) }),
  z.object({
    kind: z.literal('invoice'),
    ref,
    order: ref,
    label: z.string().min(1).max(60),
    currency,
    netCents: cents,
    totalCents: cents.min(1),
    dueOn: z.iso.date(),
    payTo: z.string().max(60).nullable(),
  }),
  z.object({ kind: z.literal('invoice_void'), ref }),
]);
type Message = z.output<typeof message>;
type Of<K extends Message['kind']> = Extract<Message, { kind: K }>;

/** Puts it in the post; `runPartners` takes it there, in order. */
function say(ctx: Ctx, id: string, m: Message): void {
  ctx.db
    .prepare("UPDATE partners SET outbox = json_insert(outbox, '$[#]', json(?)) WHERE id = ?")
    .run(JSON.stringify(m), id);
}

export interface PartnerDoc {
  id: string;
  partnerId: string;
  kind: 'order_out' | 'order_in' | 'invoice_out' | 'invoice_in';
  ref: string;
  state: 'new' | 'accepted' | 'declined' | 'cancelled';
  purchaseOrderId: string | null;
  quoteId: string | null;
  invoiceId: string | null;
  billId: string | null;
  /** The order as it came in, or how much of each line they have sent. */
  heard: unknown;
  told: unknown;
  createdAt: string;
}
const DOC = `SELECT id, partner_id AS partnerId, kind, ref, state, purchase_order_id AS purchaseOrderId,
    quote_id AS quoteId, invoice_id AS invoiceId, bill_id AS billId, heard, told,
    created_at AS createdAt FROM partner_docs`;
const fromDoc = (r: unknown): PartnerDoc => {
  const d = r as PartnerDoc & { heard: string | null; told: string | null };
  const read = (s: string | null): unknown => (s === null ? null : JSON.parse(s));
  return { ...d, heard: read(d.heard), told: read(d.told) };
};
function findDoc(ctx: Ctx, partnerId: string, kind: PartnerDoc['kind'], r: string) {
  const found = ctx.db
    .prepare(`${DOC} WHERE partner_id = ? AND kind = ? AND ref = ?`)
    .get(partnerId, kind, r);
  return found === undefined ? null : fromDoc(found);
}
const docsOf = (ctx: Ctx, partnerId: string, kind: PartnerDoc['kind']): PartnerDoc[] =>
  ctx.db
    .prepare(`${DOC} WHERE partner_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 500`)
    .all(partnerId, kind)
    .map(fromDoc);
function addDoc(
  ctx: Ctx,
  d: Pick<PartnerDoc, 'partnerId' | 'kind' | 'ref'> & Partial<PartnerDoc>,
): void {
  ctx.db
    .prepare(
      `INSERT INTO partner_docs (id, partner_id, kind, ref, state, purchase_order_id, quote_id, invoice_id, bill_id, heard, told, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.newId(),
      d.partnerId,
      d.kind,
      d.ref,
      d.state ?? 'new',
      d.purchaseOrderId ?? null,
      d.quoteId ?? null,
      d.invoiceId ?? null,
      d.billId ?? null,
      d.heard === undefined ? null : JSON.stringify(d.heard),
      null,
      timestamp(ctx),
    );
}
const setState = (ctx: Ctx, d: PartnerDoc, state: PartnerDoc['state']) =>
  ctx.db.prepare('UPDATE partner_docs SET state = ? WHERE id = ?').run(state, d.id);
const keepIn = (ctx: Ctx, d: PartnerDoc, column: 'heard' | 'told', value: unknown) =>
  ctx.db
    .prepare(`UPDATE partner_docs SET ${column} = ? WHERE id = ?`)
    .run(JSON.stringify(value), d.id);

/* ------------------------------------------------------------------ what comes in */

/** Whether a webhook that came in is from another SAM. */
export const isPartnerHook = (ctx: Ctx, hookId: string): boolean =>
  ctx.db.prepare('SELECT 1 FROM partners WHERE my_hook = ?').get(hookId) !== undefined;

/** Takes in what another SAM said. The same message twice does nothing the second time. */
export function receiveFromPartner(ctx: Ctx, hookId: string, body: string): void {
  const p = ctx.db.prepare(`${SELECT} WHERE my_hook = ?`).get(hookId) as Row | undefined;
  if (p === undefined) throw notFound('Firm', hookId);
  const text = openText(keyOf(ctx, p.id), hookId, body);
  if (text === null) throw new SamError('UNAUTHORIZED', 'Not sealed with the key of this firm');
  const read = z
    .object({ n: z.number().int().positive(), message })
    .safeParse(JSON.parse(text) as unknown);
  // A newer SAM may say things this one doesn't know yet.
  if (!read.success) throw new SamError('VALIDATION', `${p.name} sent something SAM can’t read`);
  const { n, message: m } = read.data;
  if (n <= p.heardN || p.status === 'stopped') return;
  ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE partners SET heard_n = ? WHERE id = ?').run(n, p.id);
    hear(ctx, p, m);
  })();
}

const task = (ctx: Ctx, title: string, details: string) =>
  createTask(ctx, { title, details, dueAt: timestamp(ctx) });

function hear(ctx: Ctx, p: Row, m: Message): void {
  if (m.kind === 'hello') {
    if (p.status !== 'invited' || (p.expiresAt ?? '') < timestamp(ctx)) return;
    ctx.db
      .prepare('UPDATE partners SET name = ?, url = ?, their_hook = ? WHERE id = ?')
      .run(m.name, m.url, m.hook, p.id);
    setStatus(ctx, p.id, 'asked');
    task(
      ctx,
      `${m.name} wants to connect`,
      'They used your code. Look at it under Money, Firms with SAM, and say yes or no.',
    );
    return;
  }
  if (m.kind === 'stop') {
    setStatus(ctx, p.id, 'stopped', 'them');
    ctx.db.prepare("UPDATE partners SET outbox = '[]' WHERE id = ?").run(p.id);
    return;
  }
  if (m.kind === 'yes') {
    if (p.status === 'waiting') setStatus(ctx, p.id, 'active');
    return;
  }
  // Nothing of business before both said yes.
  if (p.status !== 'active') return;
  if (m.kind === 'order') {
    orderArrives(ctx, p, m);
    return;
  }
  if (m.kind === 'invoice') {
    invoiceArrives(ctx, p, m);
    return;
  }
  if (m.kind === 'answer' || m.kind === 'sent') {
    const d = findDoc(ctx, p.id, 'order_out', m.ref);
    if (d?.purchaseOrderId == null) return;
    if (m.kind === 'sent') {
      keepIn(ctx, d, 'heard', m.quantities);
      return;
    }
    setState(ctx, d, m.accepted ? 'accepted' : 'declined');
    const label = `purchase order ${String(getPurchaseOrder(ctx, d.purchaseOrderId).number)}`;
    if (!m.accepted) {
      task(ctx, `${p.name} can’t deliver ${label}`, 'Cancel it, and order somewhere else.');
    }
    return;
  }
  if (m.kind === 'order_cancelled') {
    const d = findDoc(ctx, p.id, 'order_in', m.ref);
    if (d === null || d.state === 'cancelled') return;
    setState(ctx, d, 'cancelled');
    task(ctx, `${p.name} cancelled an order`, 'Look at it under Money, Firms with SAM.');
    return;
  }
  const d = findDoc(ctx, p.id, 'invoice_in', m.ref);
  if (d === null || d.state === 'cancelled') return;
  setState(ctx, d, 'cancelled');
  const bill = d.billId === null ? null : getBill(ctx, d.billId);
  if (bill !== null && bill.paidOn === null) {
    updateBill(ctx, bill.id, {
      note: `They took this invoice back. Don’t pay it. ${bill.note ?? ''}`.trim().slice(0, 2000),
    });
  }
  task(
    ctx,
    `${p.name} took back invoice ${bill?.reference ?? ''}`,
    'Look at it under Bills to pay.',
  );
}

/** An order becomes a draft sale: a quote with their lines and prices, for us to look at. */
function orderArrives(ctx: Ctx, p: Row, m: Of<'order'>): void {
  if (findDoc(ctx, p.id, 'order_in', m.ref) !== null) return;
  let companyId = p.companyId;
  if (companyId === null) {
    const known = listCompanies(ctx, { search: p.name }).items.find(
      (c) => c.name.toLowerCase() === p.name.toLowerCase(),
    );
    companyId = known?.id ?? createCompany(ctx, { name: p.name }).id;
    ctx.db.prepare('UPDATE partners SET company_id = ? WHERE id = ?').run(companyId, p.id);
  }
  const products = listProducts(ctx).filter((x) => x.currency === m.currency);
  const same = (a: string | null, b: string | null) =>
    a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
  const quote = createQuote(ctx, {
    title: `Order ${String(m.number)} from ${p.name}`,
    companyId,
    currency: m.currency,
    notes:
      [m.notes, m.expectedOn === null ? null : `Wanted by ${m.expectedOn}.`]
        .filter((x) => x !== null && x !== '')
        .join('\n') || null,
    lines: m.lines.map((l) => {
      const product =
        products.find((x) => same(x.sku, l.sku)) ?? products.find((x) => same(x.name, l.name));
      return {
        ...(product === undefined ? {} : { productId: product.id }),
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitCents / 100,
      };
    }),
  });
  addDoc(ctx, { partnerId: p.id, kind: 'order_in', ref: m.ref, quoteId: quote.id, heard: m });
  task(
    ctx,
    `Look at an order from ${p.name}`,
    `For ${formatMoney(quote.totalCents, quote.currency)}. Say yes or no under Money, Firms with SAM.`,
  );
}

/** An invoice for an order we placed becomes a bill to pay. */
function invoiceArrives(ctx: Ctx, p: Row, m: Of<'invoice'>): void {
  if (findDoc(ctx, p.id, 'invoice_in', m.ref) !== null) return;
  const order = findDoc(ctx, p.id, 'order_out', m.order);
  if (order?.purchaseOrderId == null) return;
  const po = getPurchaseOrder(ctx, order.purchaseOrderId);
  const money = (c: number) => formatMoney(c, m.currency);
  const odd =
    m.currency !== po.currency
      ? `The order was in ${po.currency}.`
      : m.netCents > po.totalCents
        ? `This is more than you ordered: ${money(m.netCents)} without tax, and the order was ${money(po.totalCents)}.`
        : null;
  const bill = createBill(ctx, {
    supplierId: po.supplierId,
    amount: m.totalCents / 100,
    currency: m.currency,
    dueOn: m.dueOn,
    reference: m.label,
    purchaseOrderId: po.id,
    payTo: m.payTo,
    note: odd,
  });
  addDoc(ctx, { partnerId: p.id, kind: 'invoice_in', ref: m.ref, billId: bill.id });
}

/* ------------------------------------------------------------------ what we decide */

function orderIn(ctx: Ctx, docId: string): { p: Row; d: PartnerDoc; quoteId: string } {
  const found = ctx.db.prepare(`${DOC} WHERE id = ? AND kind = 'order_in'`).get(docId);
  if (found === undefined) throw notFound('Order', docId);
  const d = fromDoc(found);
  if (d.state !== 'new') throw new SamError('CONFLICT', 'This order was answered already');
  if (d.quoteId === null) throw new SamError('CONFLICT', 'The draft of this order was deleted');
  const p = row(ctx, d.partnerId);
  if (p.status !== 'active') {
    throw new SamError('CONFLICT', `The connection with ${p.name} has stopped`);
  }
  return { p, d, quoteId: d.quoteId };
}

/** Our yes to their order: the draft becomes a sales order, and they are told. */
export function acceptPartnerOrder(ctx: Ctx, docId: string): SalesOrder {
  const { p, d, quoteId } = orderIn(ctx, docId);
  const asked = (d.heard as Of<'order'>).lines;
  const q = getQuote(ctx, quoteId);
  const same =
    q.lines.length === asked.length &&
    q.lines.every((l, i) => {
      const a = asked[i];
      return a?.quantity === l.quantity && a.unitCents === l.unitPriceCents && l.discountBp === 0;
    });
  if (!same) {
    throw new SamError(
      'CONFLICT',
      `You changed the lines or prices ${p.name} ordered. Say no here, and send them the quote instead.`,
    );
  }
  return ctx.db.transaction(() => {
    const at = timestamp(ctx);
    // They asked for exactly this, so it counts as sent to them and accepted by them.
    if (q.status === 'draft') {
      ctx.db
        .prepare("UPDATE quotes SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?")
        .run(at, at, q.id);
    }
    decideQuote(ctx, q.id, { decision: 'accepted', by: `${p.name}, from their SAM` });
    const order = orderFromQuote(ctx, q.id);
    setState(ctx, d, 'accepted');
    say(ctx, p.id, { kind: 'answer', ref: d.ref, accepted: true });
    return order;
  })();
}

export function declinePartnerOrder(ctx: Ctx, docId: string): void {
  const { p, d } = orderIn(ctx, docId);
  ctx.db.transaction(() => {
    setState(ctx, d, 'declined');
    say(ctx, p.id, { kind: 'answer', ref: d.ref, accepted: false });
  })();
}

/** What they say they sent and we have not counted in yet, by line. */
const onTheWay = (po: PurchaseOrder, heard: unknown) =>
  po.lines.flatMap((l, i) => {
    const sent = Math.min(Math.floor((heard as number[] | null)?.[i] ?? 0), l.quantity);
    return sent > l.received
      ? [{ lineId: l.id, name: l.name, quantity: sent - l.received, alreadyReceived: l.received }]
      : [];
  });

/** It arrived as they said: everything they sent is counted into stock. */
export function partnerDeliveryArrived(ctx: Ctx, docId: string): PurchaseOrder {
  const found = ctx.db.prepare(`${DOC} WHERE id = ? AND kind = 'order_out'`).get(docId);
  const d = found === undefined ? null : fromDoc(found);
  if (d?.purchaseOrderId == null) throw notFound('Order', docId);
  const items = onTheWay(getPurchaseOrder(ctx, d.purchaseOrderId), d.heard);
  if (items.length === 0) throw new SamError('CONFLICT', 'There is nothing new to count in');
  return receivePurchaseOrder(
    ctx,
    d.purchaseOrderId,
    items.map(({ name: _name, ...i }) => i),
  );
}

export interface PartnerWork {
  partners: Partner[];
  /** Their orders, newest first. */
  theirOrders: {
    id: string;
    partnerId: string;
    partner: string;
    state: PartnerDoc['state'];
    number: number;
    at: string;
    quoteId: string | null;
    orderId: string | null;
    totalCents: number | null;
    currency: string;
    lines: { name: string; quantity: number; unitCents: number }[];
  }[];
  /** Our orders with them. */
  ourOrders: {
    id: string;
    partner: string;
    state: PartnerDoc['state'];
    at: string;
    purchaseOrderId: string;
    number: number;
    status: PurchaseOrder['status'];
    onTheWay: { name: string; quantity: number }[];
  }[];
}

/** Everything the screen shows. */
export function partnerWork(ctx: Ctx): PartnerWork {
  const partners = listFirms(ctx);
  return {
    partners,
    theirOrders: partners.flatMap((p) =>
      docsOf(ctx, p.id, 'order_in').map((d) => {
        const asked = d.heard as Of<'order'>;
        const quote = d.quoteId === null ? null : getQuote(ctx, d.quoteId);
        return {
          id: d.id,
          partnerId: p.id,
          partner: p.name,
          state: d.state,
          number: asked.number,
          at: d.createdAt,
          quoteId: d.quoteId,
          orderId:
            d.quoteId === null ? null : (listOrders(ctx, { quoteId: d.quoteId })[0]?.id ?? null),
          totalCents: quote?.totalCents ?? null,
          currency: asked.currency,
          lines: asked.lines.map(({ sku: _sku, ...l }) => l),
        };
      }),
    ),
    ourOrders: partners.flatMap((p) =>
      docsOf(ctx, p.id, 'order_out').flatMap((d) => {
        if (d.purchaseOrderId === null) return [];
        const po = getPurchaseOrder(ctx, d.purchaseOrderId);
        return [
          {
            id: d.id,
            partner: p.name,
            state: d.state,
            at: d.createdAt,
            purchaseOrderId: po.id,
            number: po.number,
            status: po.status,
            onTheWay: po.status === 'cancelled' ? [] : onTheWay(po, d.heard),
          },
        ];
      }),
    ),
  };
}

/* ------------------------------------------------------------------ what goes out */

/** Looks at what changed since they were last told, and puts that in the post. */
function notice(ctx: Ctx, p: Row): void {
  if (p.supplierId !== null) {
    for (const po of listPurchaseOrders(ctx, { supplierId: p.supplierId })) {
      const d = findDoc(ctx, p.id, 'order_out', po.id);
      if (d === null) {
        // Only what was ordered since both said yes: older orders went another way.
        if (po.status !== 'ordered' || (po.orderedAt ?? '') < (p.activeAt ?? '')) continue;
        const skus = ctx.db.prepare('SELECT sku FROM products WHERE id = ?').pluck();
        addDoc(ctx, { partnerId: p.id, kind: 'order_out', ref: po.id, purchaseOrderId: po.id });
        say(ctx, p.id, {
          ...{ kind: 'order', ref: po.id, number: po.number, currency: po.currency },
          ...{ expectedOn: po.expectedOn, notes: po.notes },
          lines: po.lines.map((l) => ({
            name: l.name,
            sku: (skus.get(l.productId) as string | null | undefined) ?? null,
            quantity: l.quantity,
            unitCents: l.unitCostCents,
          })),
        });
      } else if (po.status === 'cancelled' && d.state !== 'cancelled') {
        setState(ctx, d, 'cancelled');
        if (d.state !== 'declined') say(ctx, p.id, { kind: 'order_cancelled', ref: po.id });
      }
    }
  }
  for (const d of docsOf(ctx, p.id, 'order_in')) {
    if (d.quoteId === null || (d.state !== 'accepted' && d.state !== 'cancelled')) continue;
    const made = listOrders(ctx, { quoteId: d.quoteId })[0];
    if (made === undefined) continue;
    const order = getOrder(ctx, made.id);
    const quantities = order.lines.map((l) => l.delivered);
    const before = (d.told as number[] | null) ?? quantities.map(() => 0);
    if (JSON.stringify(quantities) !== JSON.stringify(before)) {
      keepIn(ctx, d, 'told', quantities);
      say(ctx, p.id, { kind: 'sent', ref: d.ref, quantities });
    }
    for (const { id } of order.invoices) tellInvoice(ctx, p, d.ref, id);
  }
}

function tellInvoice(ctx: Ctx, p: Row, orderRef: string, invoiceId: string): void {
  const inv = getInvoice(ctx, invoiceId);
  const d = findDoc(ctx, p.id, 'invoice_out', inv.id);
  if (d === null) {
    if (inv.status !== 'open' && inv.status !== 'paid') return;
    const account = accountFor(getPayDetails(ctx), inv.currency);
    addDoc(ctx, { partnerId: p.id, kind: 'invoice_out', ref: inv.id, invoiceId: inv.id });
    say(ctx, p.id, {
      ...{ kind: 'invoice', ref: inv.id, order: orderRef, label: invoiceLabel(inv) },
      currency: inv.currency,
      netCents: inv.totalCents - inv.taxCents,
      totalCents: inv.totalCents,
      dueOn: inv.dueDate ?? businessToday(ctx),
      payTo: account?.iban ?? account?.accountNumber ?? null,
    });
  } else if (inv.status === 'void' && d.state !== 'cancelled') {
    setState(ctx, d, 'cancelled');
    say(ctx, p.id, { kind: 'invoice_void', ref: inv.id });
  }
}

/** Posts one firm's waiting messages, in order; stops at the first that does not get through. */
async function post(ctx: Ctx, id: string, deps: PublicFetchDeps): Promise<void> {
  for (;;) {
    const p = row(ctx, id);
    const [next] = JSON.parse(p.outbox) as Message[];
    if (next === undefined || p.url === null || p.theirHook === null) return;
    const n = p.sentN + 1;
    // Counted first: a number used twice would make them skip what it stood for.
    ctx.db.prepare('UPDATE partners SET sent_n = ? WHERE id = ?').run(n, id);
    const body = sealText(keyOf(ctx, id), p.theirHook, JSON.stringify({ n, message: next }));
    const res = await publicFetch(
      new URL(`${p.url}/hooks/${p.theirHook}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'User-Agent': 'SAM/1' },
        body,
        signal: AbortSignal.timeout(15_000),
      },
      deps,
    );
    await res.body?.cancel();
    if (!res.ok) throw new SamError('CONFLICT', `Their relay answered ${String(res.status)}`);
    ctx.db
      .prepare(
        "UPDATE partners SET outbox = json_remove(outbox, '$[0]'), problem = NULL WHERE id = ?",
      )
      .run(id);
  }
}

/** Notices what changed for each connected firm and sends it. One that fails is tried again. */
export async function runPartners(ctx: Ctx, deps: PublicFetchDeps = {}): Promise<void> {
  const rows = ctx.db
    .prepare(`${SELECT} WHERE status = 'active' OR outbox <> '[]' ORDER BY id`)
    .all() as Row[];
  for (const p of rows) {
    try {
      if (p.status === 'active')
        ctx.db.transaction(() => {
          notice(ctx, p);
        })();
      await post(ctx, p.id, deps);
    } catch (error) {
      const why = isSamError(error) ? error.message : 'Their relay can’t be reached now.';
      ctx.db.prepare('UPDATE partners SET problem = ? WHERE id = ?').run(why, p.id);
    }
  }
}

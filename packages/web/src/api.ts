import { locale, say } from './language.js';

/** Talks to SAM's app API on this computer. Every call is POST /api/<operation>. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** What somebody else changed since the form was opened (see saveRecord.ts). */
    readonly changed?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** True in the practice copy, which has the same screens under /practice/. */
export const practising =
  typeof window !== 'undefined' && window.location.pathname.startsWith('/practice/');
const API = practising ? '/practice/api' : '/api';

let pending = 0;
/** How many API calls are still waiting for an answer (the AI strip speeds up while slow ones are out). */
export function pendingCalls(): number {
  return pending;
}
function setPending(n: number): void {
  pending = n;
  // No window in the Node unit tests.
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('sam:busy'));
}

let problem: string | null = null;
/** The last thing that failed, for a report to SAM's makers: no names, no words people typed. */
export const lastProblem = () => problem;
function noteProblem(what: string): void {
  problem = `${what}, ${new Date().toISOString()}`;
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    const error: unknown = e.error;
    noteProblem(
      `${error instanceof Error ? error.name : 'Error'} at ${e.filename.split('/').at(-1) ?? ''}:${String(e.lineno)}:${String(e.colno)}`,
    );
  });
}

export async function call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  setPending(pending + 1);
  try {
    return await send<T>(op, withShowIn(op, args));
  } catch (e) {
    noteProblem(`${op} answered ${e instanceof ApiError ? String(e.status) : 'nothing'}`);
    throw e;
  } finally {
    setPending(pending - 1);
  }
}

/** Like `call`, for answers that take a while: `onProgress` hears how it is going meanwhile. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- callers name what they hear
export async function callWithProgress<T, P>(
  op: string,
  args: Record<string, unknown>,
  onProgress: (p: P) => void,
): Promise<T> {
  setPending(pending + 1);
  try {
    const res = await post(op, args, { Accept: 'application/x-ndjson' });
    // Refused before it began: an ordinary answer.
    if (!res.ok || res.body === null) return await read<T>(res);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      const lines = (rest + (value ?? '')).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const piece = JSON.parse(line) as {
          progress?: P;
          result?: T;
          error?: { message: string };
          status?: number;
        };
        if (piece.error !== undefined) throw new ApiError(piece.status ?? 500, piece.error.message);
        if (piece.progress !== undefined) onProgress(piece.progress);
        if ('result' in piece) return piece.result;
      }
      if (done) throw new ApiError(500, 'The answer stopped halfway. Please try again.');
    }
  } finally {
    setPending(pending - 1);
  }
}

/** When somebody last typed or clicked here: night work on the Mac waits for them. */
let touched = 0;
for (const e of typeof window === 'undefined' ? [] : ['pointerdown', 'keydown']) {
  window.addEventListener(e, () => (touched = Date.now()), { passive: true });
}

const post = (op: string, args: Record<string, unknown>, headers: Record<string, string> = {}) =>
  fetch(`${API}/${op}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-SAM-Request': '1',
      ...(Date.now() - touched < 60_000 ? { 'X-SAM-Here': '1' } : {}),
      ...headers,
    },
    body: JSON.stringify(args),
  });

const send = async <T>(op: string, args: Record<string, unknown>): Promise<T> =>
  read<T>(await post(op, args));

async function read<T>(res: Response): Promise<T> {
  let body: {
    result?: unknown;
    error?: { message?: string; changed?: Record<string, unknown> };
  } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // Not JSON: fall through to the status check.
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body.error?.message ?? `Something went wrong (${String(res.status)})`,
      body.error?.changed,
    );
  }
  return ('result' in body ? body.result : body) as T;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'admin' | 'staff' | 'viewer';
  /** Their role as people know it: SAM's own, or one the business made. */
  roleId?: string;
  roleName?: string;
  /** What they see when it is set for them alone; null follows their role. */
  ownSees?: 'own' | 'team' | 'all' | null;
  team?: string | null;
  lastLoginAt: string | null;
  disabledAt: string | null;
  twoStepOn?: boolean;
  /** Their own time zone; null follows the business. */
  timezone?: string | null;
  /** The language of their screens; null is English. */
  language?: string | null;
  /** The days away, both included, and who takes new work meanwhile. */
  awayFrom?: string | null;
  awayUntil?: string | null;
  standInId?: string | null;
}

export interface OutgoingWebhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  secret: string;
  failuresInRow: number;
  disabledAt: string | null;
  disabledReason: string | null;
}

export interface WebhookDelivery {
  id: string;
  eventType: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled';
  attempts: number;
  nextAttemptAt: string | null;
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
}

export interface TwoStepStatus {
  on: boolean;
  settingUp: boolean;
  recoveryCodesLeft: number;
  requiredForEveryone: boolean;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string | null;
}

export interface Contact {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  lifecycleStage: string;
  source: string | null;
  country: string | null;
  region: string | null;
  postcode: string | null;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  labels?: string[];
  /** Which AI made it, and who approved it; null when a person did. */
  madeByAi?: string | null;
}

export interface Task {
  id: string;
  title: string;
  status: 'open' | 'done';
  priority: 'low' | 'normal' | 'high';
  details: string | null;
  dueAt: string | null;
  remindAt: string | null;
  repeat?: string | null;
  contactId: string | null;
  projectId?: string | null;
  /** Who does it; null is anyone on the team. */
  ownerId: string | null;
  /** The kind of task, from the team's own list. */
  type: string | null;
  custom: Record<string, unknown>;
  /** The bigger task it is a step of. */
  parentId: string | null;
  parentTitle: string | null;
  steps: { done: number; total: number };
  /** Tasks that must be done before this one can start. */
  waitsFor: { id: string; title: string; done: boolean }[];
  /** Which AI made it, and who approved it; null when a person did. */
  madeByAi?: string | null;
}

/** A job for a customer, made of tasks (core's Project). */
export interface Project {
  id: string;
  name: string;
  details: string | null;
  status: 'planned' | 'active' | 'on_hold' | 'done';
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  dealId: string | null;
  dealName: string | null;
  ownerId: string | null;
  startsOn: string | null;
  dueOn: string | null;
  late: boolean;
  doneTasks: number;
  totalTasks: number;
}

export interface Stage {
  id: string;
  name: string;
  probability: number;
  outcome: string;
}
export interface Pipeline {
  id: string;
  name: string;
  stages: Stage[];
}
export interface Deal {
  id: string;
  name: string;
  pipelineId: string;
  stageId: string;
  amountCents: number | null;
  currency: string;
  contactId: string | null;
  closeDate: string | null;
  ownerId: string | null;
  custom?: Record<string, unknown>;
  updatedAt: string;
  /** Why it was won or lost. */
  reason?: string | null;
  /** Who else the customer looked at. */
  competitor?: string | null;
  labels?: string[];
  /** Which AI made it, and who approved it; null when a person did. */
  madeByAi?: string | null;
}

export interface Ticket {
  id: string;
  number: number;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  contactId: string | null;
  assignee: string | null;
  mergedInto: string | null;
  assetId: string | null;
  problemId: string | null;
  typeId: string | null;
  tags: string[];
  createdAt: string;
  resolutionDueAt: string | null;
  /** Which AI made it, and who approved it; null when a person did. */
  madeByAi?: string | null;
}
/** One step of a ticket's checklist. */
export interface TicketStep {
  id: string;
  text: string;
  doneAt: string | null;
  doneBy: string | null;
  /** The plan rule that added it. */
  because: string | null;
}
export interface TicketTemplate {
  id: string;
  name: string;
  subject: string;
  body: string | null;
  priority: string;
  assignee: string | null;
  tags: string[];
  steps: string[];
}
/** An item of equipment a customer has (core's Asset). */
export interface Asset {
  id: string;
  name: string;
  kind: string;
  serial: string | null;
  status: 'active' | 'in_repair' | 'retired';
  companyId: string | null;
  companyName: string | null;
  contactId: string | null;
  contactName: string | null;
  purchasedOn: string | null;
  renewsOn: string | null;
  notes: string | null;
}
export interface TicketMessage {
  id: string;
  kind: 'customer' | 'reply' | 'note';
  author: string | null;
  body: string;
  createdAt: string;
}

export interface Invoice {
  id: string;
  number: number;
  status: string;
  contactId: string | null;
  currency: string;
  dueDate: string | null;
  totalCents: number;
  paidCents: number;
  /** Taken off by credit notes. */
  creditedCents: number;
  balanceCents: number;
  overdue: boolean;
}
/** Own prices per product for some companies (core's PriceList). */
export interface PriceList {
  id: string;
  name: string;
  currency: string;
  prices: { productId: string; minQuantity: number; unitPriceCents: number }[];
  companies: number;
}
export interface CreditNote {
  id: string;
  number: number;
  reason: string | null;
  currency: string;
  issueDate: string;
  totalCents: number;
  refundCents: number;
  lines: { invoiceLineId: string | null; name: string; quantity: number }[];
}
/** What a customer ordered by accepting a quote (core's SalesOrder). */
export interface SalesOrder {
  id: string;
  number: number;
  status: 'open' | 'part_delivered' | 'delivered' | 'cancelled';
  quoteId: string;
  contactId: string | null;
  currency: string;
  totalCents: number;
  notes: string | null;
  lines: {
    id: string;
    name: string;
    quantity: number;
    unitPriceCents: number;
    delivered: number;
    invoiced: number;
  }[];
  invoices: { id: string; number: number; status: string }[];
  createdAt: string;
}
export interface Quote {
  id: string;
  number: number;
  title: string;
  status: string;
  currency: string;
  totalCents: number;
}

export interface Kpi {
  key: string;
  label: string;
  text: string;
  change: number | null;
}

export interface ReportResult {
  title: string;
  rows: {
    key: string;
    value: number;
    text: string;
    /** The same in the period before, when comparing; `change` is a percentage. */
    before?: { value: number; text: string; change: number | null };
  }[];
  total: number;
  totalText: string;
  before?: { total: number; totalText: string; change: number | null };
  chart: string;
  /** Currencies with no exchange rate, left out of a money report. */
  missingRates?: string[];
}

export interface Workflow {
  id: string;
  name: string;
  status: 'draft' | 'active' | 'paused';
  version: number;
  definition: unknown;
  updatedAt: string;
}

/** How an automation did over the last `days` days. */
export interface WorkflowResults {
  days: number;
  started: number;
  finished: number;
  failed: number;
  successRate: number | null;
  typicalMinutes: number | null;
  failures: { nodeId: string | null; message: string; count: number }[];
}

export interface ActionInfo {
  name: string;
  label: string;
  description: string;
  settings: JsonSchema;
}
export interface JsonSchema {
  title?: string;
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  description?: string;
  minimum?: number;
  maximum?: number;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
}

/** A small table automations look things up in (core's LookupTable). */
export interface LookupTable {
  id: string;
  name: string;
  columns: { key: string; label: string }[];
  rows: number;
  updatedAt: string;
}

export interface PlannedChange {
  id: string;
  tool: string;
  args: unknown;
  summary: string;
}

// ---- "Show amounts in": one currency for every amount on screen, at today's rate ----

const SHOW_IN_KEY = 'sam.showIn';
// Null until the rates load (setShowIn), so nothing is converted with rates we don't have yet.
let showIn: string | null = null;
/** How many of each currency make 1 home unit (latest rates); the home currency is 1. */
let rates: Record<string, number> = {};

/** The currency every amount is shown in, or null to show each in its own currency. */
export const shownCurrency = () => showIn;

/** The currency chosen last time on this computer. */
export const savedShowIn = () => localStorage.getItem(SHOW_IN_KEY);

export function setShowIn(code: string | null, latest: CurrencySetup): void {
  rates = Object.fromEntries([
    ...latest.rates.map((r) => [r.currency, r.rate] as const),
    [latest.home, 1],
  ]);
  showIn = code !== null && code in rates ? code : null;
  if (showIn === null) localStorage.removeItem(SHOW_IN_KEY);
  else localStorage.setItem(SHOW_IN_KEY, showIn);
}

/** `cents` of `from` in the shown currency at today's rate, or null when it can't be converted. */
export function toShown(cents: number, from: string): number | null {
  if (showIn === null || from === showIn) return null;
  const a = rates[from];
  const b = rates[showIn];
  return a === undefined || b === undefined ? null : Math.round((cents / a) * b);
}

/** Totals the server adds up (reports, overview, forecast, dashboards) come in the shown currency. */
function withShowIn(op: string, args: Record<string, unknown>): Record<string, unknown> {
  if (showIn === null || args.currency !== undefined) return args;
  if (op === 'report') {
    const d = args.definition as Record<string, unknown> | undefined;
    return d === undefined || d.currency !== undefined
      ? args
      : { ...args, definition: { ...d, currency: showIn } };
  }
  return op === 'overview' || op === 'forecast' || op === 'dashboard'
    ? { ...args, currency: showIn }
    : args;
}

/** Money in cents, as people read it, in the shown currency when one is chosen. */
export function money(cents: number | null, currency: string): string {
  if (cents === null) return '—';
  const shown = toShown(cents, currency);
  return shown === null ? ownMoney(cents, currency) : ownMoney(shown, showIn ?? currency);
}

/** Money in its own currency, never converted (what a quote or invoice itself says). */
export function ownMoney(cents: number | null, currency: string): string {
  if (cents === null) return '—';
  try {
    return new Intl.NumberFormat(locale(), { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

/** Amounts in several currencies (cents by currency code), e.g. "$1,500.00 + €20.00". */
export function moneyByCurrency(cents: Record<string, number>): string {
  const all = Object.entries(cents).map(
    ([cur, n]) => toShown(n, cur) ?? (cur === showIn ? n : null),
  );
  const shown = all.filter((n) => n !== null);
  if (showIn !== null && all.length > 0 && shown.length === all.length)
    return ownMoney(
      shown.reduce((t, n) => t + n, 0),
      showIn,
    );
  const parts = Object.entries(cents).map(([cur, n]) => money(n, cur));
  return parts.length === 0 ? '—' : parts.join(' + ');
}

/** The signed-in person's time zone; until it is known, this computer's. */
let zone: string | undefined;
export function setZone(timeZone: string | undefined): void {
  zone = timeZone;
}

/** A moment as a date-and-time box shows it (2026-12-25T09:00), in the person's time zone. */
export function boxTime(at: string | Date | null): string {
  if (at === null) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

/** What someone put in a date-and-time box, as a moment: the other way round from `boxTime`. */
export function typedTime(local: string): string {
  const wall = Date.parse(`${local.slice(0, 16)}Z`);
  // The second look settles days on which the clocks change.
  let at = wall;
  for (let i = 0; i < 2; i++) at += wall - Date.parse(`${boxTime(new Date(at))}Z`);
  return new Date(at).toISOString();
}

export function day(iso: string | null): string {
  if (iso === null) return '—';
  // A plain date (2026-12-25) is that day everywhere, not midnight in London.
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString(locale(), {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: iso.length === 10 ? undefined : zone,
      });
}

export function when(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(locale(), {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: zone,
      });
}

/** How long ago, in plain words: "just now", "5 minutes ago", "2 days ago". */
export function ago(iso: string): string {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (Number.isNaN(seconds)) return iso;
  if (seconds < 60) return say('just now');
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  const [unit, size] = units.find(([, s]) => seconds >= s) ?? ['minute', 60];
  return new Intl.RelativeTimeFormat(locale() ?? 'en', { numeric: 'auto' }).format(
    -Math.floor(seconds / size),
    unit,
  );
}

/** One change to a field of a contact, company or deal (core's RecordChange). */
export interface RecordChange {
  id: string;
  field: string;
  label: string;
  from: string | null;
  to: string | null;
  changedBy: string;
  changedByName: string;
  changedAt: string;
}

export function personName(c: {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}): string {
  const name = [c.firstName, c.lastName].filter((p) => p !== null && p !== '').join(' ');
  return name !== '' ? name : (c.email ?? 'No name');
}

/** Saves text (or a downloaded file's bytes) as a file in the browser's downloads. */
export function saveFile(filename: string, text: string | Blob, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/** The file an operation sends back. */
export async function fileFrom(op: string, args: Record<string, unknown>): Promise<Blob> {
  const res = await fetch(`${API}/${op}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new ApiError(res.status, body.error?.message ?? 'The file could not be downloaded');
  }
  return res.blob();
}

/** Saves the file an operation sends back to the browser's downloads. */
export async function downloadFrom(
  op: string,
  args: Record<string, unknown>,
  filename: string,
): Promise<void> {
  saveFile(filename, await fileFrom(op, args), 'application/octet-stream');
}

/** Downloads contacts, companies or deals as a CSV file (opens in Excel or Google Sheets). */
export async function downloadExport(
  kind: 'contacts' | 'companies' | 'deals',
  segmentId?: string,
): Promise<void> {
  const r = await call<{ filename: string; csv: string }>('exportCsv', {
    kind,
    ...(segmentId === undefined ? {} : { segmentId }),
  });
  saveFile(r.filename, r.csv, 'text/csv;charset=utf-8');
}

/** A copy of the workspace database (core's Backup). */
export interface Backup {
  name: string;
  kind: 'automatic' | 'manual' | 'before_restore';
  sizeBytes: number;
  createdAt: string;
}

/** A dated exchange rate (core's ExchangeRate): `rate` of `currency` make 1 home unit. */
export interface ExchangeRate {
  currency: string;
  rate: number;
  day: string;
  source: 'manual' | 'fetched';
  updatedAt: string;
}

/** Home currency, latest rates, and currencies in use with no rate (core's CurrencySetup). */
export interface CurrencySetup {
  home: string;
  rates: ExchangeRate[];
  missing: string[];
  autoUpdate: boolean;
  checkedAt: string | null;
}

/** One kind of record found by the search box (see `searchRecords` in core). */
export interface SearchGroup {
  kind: 'contact' | 'company' | 'deal' | 'ticket' | 'task' | 'article';
  hits: { id: string; title: string; detail: string | null }[];
}

/** Hours or tickets a customer has bought (core's ServiceContract). Hours are in minutes. */
export interface ServiceContract {
  id: string;
  name: string;
  covers: 'person' | 'company';
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  startsOn: string;
  endsOn: string | null;
  unit: 'hours' | 'tickets';
  included: number;
  period: 'month' | 'quarter' | 'year' | 'whole';
  recurringInvoiceId: string | null;
  recurringInvoiceName: string | null;
  productId: string | null;
  productName: string | null;
  notes: string | null;
  monthlyCents: number | null;
  monthlyCurrency: string | null;
  status: 'upcoming' | 'running' | 'paused' | 'ended';
  current: { start: string; end: string | null; used: number; left: number } | null;
  nearlyUsed: boolean;
  endingSoon: boolean;
}

/** Whether a ticket's customer has a contract for it (core's Coverage). */
export interface Coverage {
  state: 'none' | 'covered' | 'used_up' | 'ended';
  contract: ServiceContract | null;
}

export interface Supplier {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  notes: string | null;
  archivedAt: string | null;
}

export interface ProductStock {
  productId: string;
  name: string;
  sku: string | null;
  tracked: boolean;
  onHand: number;
  lowLevel: number | null;
  low: boolean;
  /** How many are in each place, by place. */
  places: Record<string, number>;
}

/** Where stock is kept: the shop, a van. */
export interface StockPlace {
  id: string;
  name: string;
  main: boolean;
  archivedAt: string | null;
}

export interface StockMovement {
  id: string;
  quantity: number;
  reason: 'sold' | 'used' | 'damaged' | 'returned' | 'counted' | 'received' | 'moved';
  placeId: string;
  placeName: string;
  note: string | null;
  orderId: string | null;
  orderNumber: number | null;
  invoiceId: string | null;
  invoiceNumber: number | null;
  byName: string | null;
  createdAt: string;
}

export interface PurchaseOrder {
  id: string;
  number: number;
  supplierId: string;
  supplierName: string;
  status: 'draft' | 'ordered' | 'part_received' | 'received' | 'cancelled';
  currency: string;
  expectedOn: string | null;
  notes: string | null;
  placeId: string;
  placeName: string;
  totalCents: number;
  lines: {
    id: string;
    productId: string | null;
    name: string;
    quantity: number;
    received: number;
    unitCostCents: number;
  }[];
}

export interface ChangeRequest {
  id: string;
  number: number;
  title: string;
  reason: string;
  risk: 'low' | 'medium' | 'high';
  startsAt: string | null;
  endsAt: string | null;
  undoPlan: string | null;
  status: 'draft' | 'pending' | 'approved' | 'rejected' | 'done' | 'failed';
  requestedByName: string | null;
  requestedAt: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  outcomeNote: string | null;
  finishedAt: string | null;
  tickets: { id: string; number: number; subject: string }[];
}

export type ServiceState = 'working' | 'slow' | 'down' | 'maintenance';

/** The public status page, as the team edits it. */
export interface StatusPageData {
  url: string | null;
  services: { id: string; name: string; description: string | null; state: ServiceState }[];
  incidents: {
    id: string;
    title: string;
    serviceId: string | null;
    serviceName: string | null;
    startedAt: string;
    resolvedAt: string | null;
    updates: { id: string; message: string; at: string }[];
  }[];
}

export interface Expense {
  id: string;
  amountCents: number;
  currency: string;
  spentOn: string;
  category: string;
  supplierId: string | null;
  supplierName: string | null;
  projectId: string | null;
  projectName: string | null;
  companyId: string | null;
  companyName: string | null;
  jobId: string | null;
  note: string | null;
  billable: boolean;
  invoiceId: string | null;
  invoiceNumber: number | null;
  receiptName: string | null;
  shop: string | null;
  taxCents: number | null;
  /** The journey it pays for, when it is a mileage claim. */
  mileage?: {
    distance: number;
    unit: 'mile' | 'km';
    rate: number;
    from: string;
    to: string;
    by: string | null;
  } | null;
}

/** What SAM read on a receipt, each with the words it came from; null when not found. */
interface Seen<T> {
  value: T;
  written: string;
}
export interface ReadReceipt {
  readable: boolean;
  shop: Seen<string> | null;
  date: Seen<string> | null;
  totalCents: Seen<number> | null;
  taxCents: Seen<number> | null;
  currency: Seen<string> | null;
  supplierId: string | null;
  /** The bank account on it. */
  account: string | null;
}

/** core's DealPlan: steps shared with the buyer of a deal. */
export interface PlanStep {
  id: string;
  title: string;
  dueOn: string | null;
  who: 'us' | 'buyer';
  doneAt: string | null;
  doneBy: string | null;
}
export interface DealPlan {
  title: string;
  inPortal: boolean;
  link: { url: string | null; expiresAt: string } | null;
  steps: PlanStep[];
}

interface ExpenseSum {
  currency: string;
  totalCents: number;
  billableCents: number;
}
export interface ExpenseList {
  expenses: Expense[];
  totals: {
    byMonth: (ExpenseSum & { month: string })[];
    byProject: (ExpenseSum & { projectId: string; projectName: string })[];
  };
}

export interface CustomerHealth {
  type: 'contact' | 'company';
  id: string;
  name: string;
  score: number;
  level: 'good' | 'watch' | 'at_risk';
  reasons: { text: string; points: number }[];
  unknown: string[];
}

/** A private link to one file (core's FileLink). */
export interface FileLink {
  id: string;
  url: string | null;
  expiresAt: string;
  turnedOffAt: string | null;
  live: boolean;
  opens: number;
  lastOpenedAt: string | null;
}

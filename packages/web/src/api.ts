/** Talks to SAM's app API on this computer. Every call is POST /api/<operation>. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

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

export async function call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  setPending(pending + 1);
  try {
    return await send<T>(op, withShowIn(op, args));
  } finally {
    setPending(pending - 1);
  }
}

async function send<T>(op: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/${op}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-SAM-Request': '1' },
    body: JSON.stringify(args),
  });
  let body: { result?: unknown; error?: { message?: string } } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // Not JSON: fall through to the status check.
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body.error?.message ?? `Something went wrong (${String(res.status)})`,
    );
  }
  return ('result' in body ? body.result : body) as T;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'admin' | 'staff' | 'viewer';
  lastLoginAt: string | null;
  disabledAt: string | null;
  twoStepOn?: boolean;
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
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface Task {
  id: string;
  title: string;
  status: 'open' | 'done';
  priority: 'low' | 'normal' | 'high';
  dueAt: string | null;
  repeat?: string | null;
  contactId: string | null;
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
  updatedAt: string;
  /** Why it was won or lost. */
  reason?: string | null;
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
  createdAt: string;
  resolutionDueAt: string | null;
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
  balanceCents: number;
  overdue: boolean;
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
  rows: { key: string; value: number; text: string }[];
  total: number;
  totalText: string;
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

export interface ActionInfo {
  name: string;
  label: string;
  description: string;
  settings: JsonSchema;
}
export interface JsonSchema {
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
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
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

export function day(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function when(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
}

/** How long ago, in plain words: "just now", "5 minutes ago", "2 days ago". */
export function ago(iso: string): string {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (Number.isNaN(seconds)) return iso;
  if (seconds < 60) return 'just now';
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  const [unit, size] = units.find(([, s]) => seconds >= s) ?? ['minute', 60];
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(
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
}

/** One kind of record found by the search box (see `searchRecords` in core). */
export interface SearchGroup {
  kind: 'contact' | 'company' | 'deal' | 'ticket' | 'task' | 'article';
  hits: { id: string; title: string; detail: string | null }[];
}

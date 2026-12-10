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
    return await send<T>(op, args);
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
}

export interface Ticket {
  id: string;
  number: number;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  contactId: string | null;
  createdAt: string;
  resolutionDueAt: string | null;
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

/** Money in cents, as people read it. */
export function money(cents: number | null, currency: string): string {
  if (cents === null) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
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

export function personName(c: {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}): string {
  const name = [c.firstName, c.lastName].filter((p) => p !== null && p !== '').join(' ');
  return name !== '' ? name : (c.email ?? 'No name');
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
  const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = r.filename;
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

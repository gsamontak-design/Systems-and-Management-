import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { given, notFound, parseInput } from '../crm/validation.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { getSettings } from '../settings/settings.js';

/**
 * The public status page: which of the business's services work, and what is being done
 * about problems. It has its own words and tables, so nothing from tickets, customers or
 * the team can end up on it.
 */
export const SERVICE_STATES = ['working', 'slow', 'down', 'maintenance'] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];
/** Solved problems stay on the public page this long. */
export const STATUS_HISTORY_DAYS = 30;

export interface StatusService {
  id: string;
  name: string;
  description: string | null;
  state: ServiceState;
}

export interface StatusIncident {
  id: string;
  title: string;
  /** Null: it is about everything. */
  serviceId: string | null;
  serviceName: string | null;
  startedAt: string;
  resolvedAt: string | null;
  /** Newest first. */
  updates: { id: string; message: string; at: string }[];
}

const state = z.enum(SERVICE_STATES);
const message = z.string().trim().min(1).max(2000);
const serviceUpdate = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(300).nullable(),
    state,
  })
  .partial()
  .strict();
const serviceCreate = serviceUpdate.required({ name: true });
export type StatusServiceInput = z.input<typeof serviceCreate>;

const SERVICE = 'SELECT id, name, description, state FROM status_services';

export function getStatusService(ctx: Ctx, id: string): StatusService {
  const row = ctx.db.prepare(`${SERVICE} WHERE id = ?`).get(id) as StatusService | undefined;
  if (row === undefined) throw notFound('Service', id);
  return row;
}

export function listStatusServices(ctx: Ctx): StatusService[] {
  return ctx.db.prepare(`${SERVICE} ORDER BY name COLLATE NOCASE, id`).all() as StatusService[];
}

export function createStatusService(ctx: Ctx, input: StatusServiceInput): StatusService {
  const v = parseInput(serviceCreate, input, 'service');
  if (listStatusServices(ctx).length >= 100) {
    throw new SamError('CONFLICT', 'A status page can show at most 100 services');
  }
  const id = ctx.newId();
  ctx.db
    .prepare(
      'INSERT INTO status_services (id, name, description, state, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, v.name, v.description ?? null, v.state ?? 'working', timestamp(ctx));
  return getStatusService(ctx, id);
}

export function updateStatusService(
  ctx: Ctx,
  id: string,
  patch: Partial<StatusServiceInput>,
): StatusService {
  const v = parseInput(serviceUpdate, patch, 'service change');
  const next = { ...getStatusService(ctx, id), ...given(v) };
  ctx.db
    .prepare('UPDATE status_services SET name = ?, description = ?, state = ? WHERE id = ?')
    .run(next.name, next.description, next.state, id);
  return getStatusService(ctx, id);
}

/** Takes a service off the page, with its incidents. */
export function deleteStatusService(ctx: Ctx, id: string): void {
  getStatusService(ctx, id);
  ctx.db.prepare('DELETE FROM status_services WHERE id = ?').run(id);
}

interface IncidentRow {
  id: string;
  title: string;
  service_id: string | null;
  service_name: string | null;
  started_at: string;
  resolved_at: string | null;
}

const INCIDENT = `SELECT i.*, s.name AS service_name FROM status_incidents i
  LEFT JOIN status_services s ON s.id = i.service_id`;

const incidentFromRow = (ctx: Ctx, r: IncidentRow): StatusIncident => ({
  id: r.id,
  title: r.title,
  serviceId: r.service_id,
  serviceName: r.service_name,
  startedAt: r.started_at,
  resolvedAt: r.resolved_at,
  updates: ctx.db
    .prepare(
      `SELECT id, message, posted_at AS at FROM status_updates WHERE incident_id = ?
       ORDER BY posted_at DESC, id DESC`,
    )
    .all(r.id) as StatusIncident['updates'],
});

export function getStatusIncident(ctx: Ctx, id: string): StatusIncident {
  const row = ctx.db.prepare(`${INCIDENT} WHERE i.id = ?`).get(id) as IncidentRow | undefined;
  if (row === undefined) throw notFound('Incident', id);
  return incidentFromRow(ctx, row);
}

/** Open incidents first, then solved ones, newest first (at most 100). */
export function listStatusIncidents(ctx: Ctx): StatusIncident[] {
  return (
    ctx.db
      .prepare(
        `${INCIDENT} ORDER BY i.resolved_at IS NOT NULL, i.started_at DESC, i.id DESC LIMIT 100`,
      )
      .all() as IncidentRow[]
  ).map((r) => incidentFromRow(ctx, r));
}

const incidentSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    serviceId: z.string().min(1).nullish(),
    /** The service's state while it lasts. */
    state: state.optional(),
    message,
  })
  .strict();

function setState(ctx: Ctx, serviceId: string | null, to: ServiceState | undefined): void {
  if (serviceId !== null && to !== undefined) updateStatusService(ctx, serviceId, { state: to });
}

const addUpdate = (ctx: Ctx, incidentId: string, text: string) =>
  ctx.db
    .prepare('INSERT INTO status_updates (id, incident_id, message, posted_at) VALUES (?, ?, ?, ?)')
    .run(ctx.newId(), incidentId, text, timestamp(ctx));

export function openStatusIncident(
  ctx: Ctx,
  input: z.input<typeof incidentSchema>,
): StatusIncident {
  const v = parseInput(incidentSchema, input, 'incident');
  const serviceId = v.serviceId == null ? null : getStatusService(ctx, v.serviceId).id;
  const id = ctx.newId();
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'INSERT INTO status_incidents (id, title, service_id, started_at) VALUES (?, ?, ?, ?)',
      )
      .run(id, v.title, serviceId, timestamp(ctx));
    addUpdate(ctx, id, v.message);
    setState(ctx, serviceId, v.state);
  })();
  return getStatusIncident(ctx, id);
}

const updateSchema = z
  .object({ message, state: state.optional(), resolved: z.boolean().optional() })
  .strict();

/** Adds a dated update. "resolved" closes the incident and shows its service as working. */
export function addStatusUpdate(
  ctx: Ctx,
  incidentId: string,
  input: z.input<typeof updateSchema>,
): StatusIncident {
  const v = parseInput(updateSchema, input, 'update');
  const incident = getStatusIncident(ctx, incidentId);
  if (incident.resolvedAt !== null) {
    throw new SamError('CONFLICT', 'This incident is solved. Start a new one instead.');
  }
  ctx.db.transaction(() => {
    addUpdate(ctx, incidentId, v.message);
    if (v.resolved === true) {
      ctx.db
        .prepare('UPDATE status_incidents SET resolved_at = ? WHERE id = ?')
        .run(timestamp(ctx), incidentId);
      const others = listStatusIncidents(ctx).some(
        (i) => i.resolvedAt === null && i.serviceId === incident.serviceId,
      );
      setState(ctx, incident.serviceId, v.state ?? (others ? undefined : 'working'));
    } else setState(ctx, incident.serviceId, v.state);
  })();
  return getStatusIncident(ctx, incidentId);
}

export function deleteStatusIncident(ctx: Ctx, id: string): void {
  getStatusIncident(ctx, id);
  ctx.db.prepare('DELETE FROM status_incidents WHERE id = ?').run(id);
}

/** Where the public page is, or null until the relay is connected. */
export function statusPageUrl(ctx: Ctx): string | null {
  const conn = getRelayConnection(ctx);
  return conn === null ? null : `${relayPublicBaseUrl(conn)}/status`;
}

/** Exactly what the public sees: each field is picked by hand, so nothing else can slip in. */
export function statusPageView(ctx: Ctx) {
  const since = new Date(ctx.now().getTime() - STATUS_HISTORY_DAYS * 86_400_000).toISOString();
  return {
    title: `${getSettings(ctx)?.businessName ?? 'Service'} status`,
    updatedAt: timestamp(ctx),
    services: listStatusServices(ctx).map((s) => ({
      name: s.name,
      description: s.description,
      state: s.state,
    })),
    incidents: listStatusIncidents(ctx)
      .filter((i) => i.resolvedAt === null || i.resolvedAt >= since)
      .map((i) => ({
        title: i.title,
        service: i.serviceName,
        startedAt: i.startedAt,
        resolvedAt: i.resolvedAt,
        updates: i.updates.slice(0, 20).map((u) => ({ message: u.message, at: u.at })),
      })),
  };
}

const PUBLISHED = 'status_page_published';

/**
 * Sends the page to the relay, which shows it at <relay>/s/<site>/status. Does nothing until
 * there is something to show, or something to take down.
 */
export async function publishStatusPage(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ services: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const view = statusPageView(ctx);
  const empty = view.services.length === 0 && view.incidents.length === 0;
  const was = ctx.db.prepare('SELECT 1 FROM workspace_meta WHERE key = ?').get(PUBLISHED);
  if (empty && was === undefined) return { services: 0 };
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/status`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(view),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the status page: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  ctx.db
    .prepare(
      empty
        ? 'DELETE FROM workspace_meta WHERE key = ?'
        : "INSERT INTO workspace_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING",
    )
    .run(PUBLISHED);
  return { services: view.services.length };
}

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { collectSealedFile } from '../channels/chatFiles.js';
import type { EmailTransport } from '../channels/email.js';
import { escapeHtml } from '../channels/templates.js';
import type { Workspace } from '../config/workspace.js';
import { createTask } from '../crm/activities.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError, isSamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { sentFiles } from '../forms/formFiles.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { createBill } from '../revenue/bills.js';
import { addDays, businessToday, formatDate } from '../revenue/documents.js';
import { defaultCurrency, formatMoney, toCents } from '../revenue/money.js';
import { getSupplier } from '../revenue/suppliers.js';
import { sha256 } from '../security/secrets.js';
import { getSettings } from '../settings/settings.js';
import { addJobPhoto, changeableJob, finishFieldJob, getFieldJob } from './fieldJobs.js';
import { sealForLink } from './portal.js';
import { tickCheck } from './visitWork.js';

/**
 * A visit done by someone outside the business (a subcontractor, kept as a supplier). They get
 * a link to one page on the relay: that visit, what they get for it, and nothing else. They say
 * yes or no, send photos and finish it there; SAM then writes down the bill to pay them.
 */
export interface JobHelper {
  jobId: string;
  supplierId: string;
  name: string;
  email: string | null;
  cents: number;
  status: 'asked' | 'accepted' | 'declined' | 'finished';
  note: string | null;
  billId: string | null;
  /** Null while the relay is not connected. */
  link: string | null;
}
interface Row extends Omit<JobHelper, 'link'> {
  token: string;
  files: string;
}
/** Must match HELPER_INFO in packages/relay/src/crypto.ts. */
export const HELPER_INFO = 'sam-helper-v1';

const SELECT = `SELECT h.job_id AS jobId, h.supplier_id AS supplierId, s.name, s.email, h.token,
    h.cents, h.status, h.note, h.bill_id AS billId, h.files
  FROM job_helpers h JOIN suppliers s ON s.id = h.supplier_id`;

const rowOf = (ctx: Ctx, jobId: string) =>
  ctx.db.prepare(`${SELECT} WHERE h.job_id = ?`).get(jobId) as Row | undefined;

export function jobHelper(ctx: Ctx, jobId: string): JobHelper | null {
  const row = rowOf(ctx, jobId);
  if (row === undefined) return null;
  const { token, files: _files, ...h } = row;
  const conn = getRelayConnection(ctx);
  return { ...h, link: conn === null ? null : `${relayPublicBaseUrl(conn)}/job/${token}` };
}

/** Gives a visit to a helper. Asking someone else makes the first link stop. */
export function askHelper(
  ctx: Ctx,
  jobId: string,
  input: { supplierId: string; amount: number },
): JobHelper {
  const v = parseInput(
    z.object({ supplierId: z.string().min(1), amount: z.number().min(0).max(1_000_000) }).strict(),
    input,
    'helper',
  );
  const j = changeableJob(ctx, jobId);
  if ((j.contactId ?? j.companyId ?? j.ticketId) === null) {
    throw new SamError('CONFLICT', 'Say who the visit is for first; photos are kept with them');
  }
  if (!relayCan(ctx, 'helpers')) {
    throw new SamError('CONFLICT', 'Connect your website relay first, or update it: the helper’s page is there'); // prettier-ignore
  }
  if (getSupplier(ctx, v.supplierId).archivedAt !== null) {
    throw new SamError('CONFLICT', 'This supplier is archived');
  }
  ctx.db
    .prepare(
      `INSERT OR REPLACE INTO job_helpers (job_id, supplier_id, token, cents, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      jobId,
      v.supplierId,
      randomBytes(24).toString('base64url'),
      toCents(v.amount),
      timestamp(ctx),
    );
  const h = jobHelper(ctx, jobId);
  if (h === null) throw notFound('Helper', jobId);
  return h;
}

export function takeHelperOff(ctx: Ctx, jobId: string): void {
  const h = jobHelper(ctx, jobId);
  if (h === null) throw notFound('Helper', jobId);
  if (h.status === 'finished') throw new SamError('CONFLICT', 'They finished it already');
  ctx.db.prepare('DELETE FROM job_helpers WHERE job_id = ?').run(jobId);
}

/** Emails the link. A person presses this; the address is the supplier's own. */
export async function emailHelper(
  ctx: Ctx,
  transport: EmailTransport,
  jobId: string,
): Promise<void> {
  const h = jobHelper(ctx, jobId);
  const settings = getSettings(ctx);
  if (h?.link == null || settings === null) throw notFound('Helper', jobId);
  if (h.email === null) {
    throw new SamError('VALIDATION', `${h.name} has no email address. Copy the link instead.`);
  }
  const j = getFieldJob(ctx, jobId);
  const messageId = `${ctx.newId()}@sam.helper`;
  const text = `Hi ${h.name},\n\n${settings.businessName} asks if you can do this job on ${formatDate(j.day)}${j.atTime === null ? '' : ` at ${j.atTime}`}.\n\nSee it, and say yes or no:\n${h.link}\n\nThis link is only for you.`;
  await transport.send({
    from: { name: settings.fromName, address: settings.fromEmail },
    to: h.email,
    subject: `${j.title}, ${formatDate(j.day)}: can you do it?`,
    text,
    html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#222">${escapeHtml(text).replaceAll('\n', '<br>').replace(h.link, `<a href="${h.link}">${h.link}</a>`)}</body></html>`, // prettier-ignore
    headers: { 'X-SAM-Message-Id': messageId },
    messageId,
  });
}

/** Puts the pages of open jobs on the relay, sealed so only their link opens them. */
export async function publishHelperJobs(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  if (!relayCan(ctx, 'helpers')) return 0;
  const business = getSettings(ctx)?.businessName ?? '';
  const rows = ctx.db
    .prepare(
      `${SELECT} JOIN field_jobs j ON j.id = h.job_id
       WHERE j.status = 'planned' AND h.status IN ('asked', 'accepted') LIMIT 1000`,
    )
    .all() as Row[];
  const entries = rows.map((h) => {
    const j = getFieldJob(ctx, h.jobId);
    return {
      id: sha256(h.token),
      expiresAt: `${addDays(j.day > businessToday(ctx) ? j.day : businessToday(ctx), 60)}T00:00:00.000Z`,
      ...sealForLink(h.token, HELPER_INFO, {
        business,
        title: j.title,
        when: `${formatDate(j.day)}${j.atTime === null ? '' : ` at ${j.atTime}`}, about ${String(j.minutes)} minutes`,
        address: j.address,
        details: j.details,
        customer: j.contactName ?? j.companyName,
        phone: j.contactPhone,
        pay: formatMoney(h.cents, defaultCurrency(ctx)),
        status: h.status,
        checks: j.checks.map((c) => ({ text: c.text, required: c.required, needs: c.needs })),
      }),
    };
  });
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/helpers`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  });
  if (!res.ok) {
    throw new SamError('CONFLICT', `The relay did not take the jobs: ${String(res.status)}`);
  }
  return entries.length;
}

const answerSchema = z.object({
  token: z.string().max(100),
  do: z.enum(['accept', 'decline', 'finish']),
  note: z.string().trim().max(5000).default(''),
  /** What was ticked on the checklist: its place, and what was read off. */
  checks: z.array(z.object({ index: z.number().int().min(0), reading: z.string().max(200) })).max(100).default([]), // prettier-ignore
  files: z.unknown().optional(),
});

/** What a helper sent from their page. */
export function receiveHelperAnswer(ctx: Ctx, input: unknown, at: Date): void {
  const v = parseInput(answerSchema, input, 'answer from a helper');
  const h = ctx.db.prepare(`${SELECT} WHERE h.token = ?`).get(v.token) as Row | undefined;
  if (h === undefined) throw notFound('Helper', 'link');
  const open = h.status === 'asked' || h.status === 'accepted';
  if (!open || (v.do !== 'finish' && h.status !== 'asked')) {
    throw new SamError('CONFLICT', 'This job was answered already');
  }
  const j = getFieldJob(ctx, h.jobId);
  const status = { accept: 'accepted', decline: 'declined', finish: 'finished' }[v.do];
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        'UPDATE job_helpers SET status = ?, note = ?, files = ?, answered_at = ? WHERE job_id = ?',
      )
      .run(
        status,
        v.note || null,
        JSON.stringify(sentFiles(v.files).map((f) => f.id)),
        at.toISOString(),
        h.jobId,
      );
    recordEvent(ctx, {
      type: `helper.${status}`,
      ...(j.contactId === null ? { anonymousId: `helper:${h.supplierId}` } : { contactId: j.contactId }), // prettier-ignore
      source: 'api',
      properties: { name: h.name, title: j.title, visitId: j.id },
    });
    if (v.do !== 'finish') return;
    const bill =
      h.cents === 0
        ? null
        : createBill(ctx, {
            supplierId: h.supplierId,
            amount: h.cents / 100,
            dueOn: addDays(businessToday(ctx), 14),
            reference: j.title.slice(0, 200),
            category: 'Subcontractors',
          });
    if (bill !== null) {
      ctx.db.prepare('UPDATE job_helpers SET bill_id = ? WHERE job_id = ?').run(bill.id, h.jobId);
    }
    finish(ctx, h, v);
  })();
}

function finish(ctx: Ctx, h: Row, v: z.infer<typeof answerSchema>): void {
  try {
    ctx.db.transaction(() => {
      for (const c of v.checks) {
        // A photo it needs is still on its way; it was sent along.
        const item = getFieldJob(ctx, h.jobId).checks[c.index];
        if (item === undefined || item.needs === 'photo') continue;
        tickCheck(ctx, h.jobId, { index: c.index, done: true, reading: c.reading || null });
      }
      finishFieldJob(ctx, h.jobId, { workDone: `${h.name}: ${v.note || 'done'}` });
    })();
  } catch (error) {
    if (!isSamError(error)) throw error;
    createTask(ctx, {
      title: `Check the visit that ${h.name} finished: ${getFieldJob(ctx, h.jobId).title}`.slice(0, 200), // prettier-ignore
      details: error.message,
      contactId: getFieldJob(ctx, h.jobId).contactId,
    });
  }
}

/** Fetches the photos helpers sent; the relay then forgets them. */
export async function collectHelperPhotos(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const rows = ctx.db.prepare(`${SELECT} WHERE h.files <> '[]'`).all() as Row[];
  let n = 0;
  for (const h of rows) {
    const ids = JSON.parse(h.files) as string[];
    while (ids.length > 0) {
      const good = await collectSealedFile(
        ctx,
        `/portal/uploads/${ids[0] ?? ''}`,
        (name, bytes) => {
          addJobPhoto(ctx, workspace, h.jobId, { name, data: bytes.toString('base64') });
        },
        fetchImpl,
      );
      if (good) n++;
      ids.shift();
      ctx.db
        .prepare('UPDATE job_helpers SET files = ? WHERE job_id = ? AND token = ?')
        .run(JSON.stringify(ids), h.jobId, h.token);
    }
  }
  return n;
}

import type { EmailTransport } from '../channels/email.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { sendDocumentEmail } from '../revenue/documents.js';
import { getSettings } from '../settings/settings.js';
import { formatBookingTime } from './booking.js';
import { requestSignature } from './signing.js';
import { createWrittenContract, deleteWrittenContract } from './writtenContracts.js';

/**
 * The paper a customer signs before a visit, such as a waiver: sent once they booked, asked for
 * again until it is signed. One signed in the last year counts for the next bookings too.
 */
interface Due {
  id: string;
  contactId: string;
  title: string;
  startsAt: string;
  templateId: string;
}
const DAY = 86_400_000;

export async function sendBookingPapers(
  ctx: Ctx,
  transport: EmailTransport,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: number; reminded: number; problems: string[] }> {
  const conn = getRelayConnection(ctx);
  const done = { sent: 0, reminded: 0, problems: [] as string[] };
  if (conn === null) return done;
  const now = ctx.now();
  const attempt = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      done.problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const due = ctx.db
    .prepare(
      `SELECT b.id, b.contact_id AS contactId, b.title, b.starts_at AS startsAt, m.template_id AS templateId
       FROM bookings b JOIN booking_more m ON m.page_id = b.page_id
       WHERE b.status = 'confirmed' AND b.starts_at > ? AND b.contact_id IS NOT NULL AND m.template_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM booking_papers p WHERE p.booking_id = b.id)
       ORDER BY b.starts_at LIMIT 50`,
    )
    .all(timestamp(ctx)) as Due[];
  const known = ctx.db
    .prepare(
      `SELECT w.id FROM booking_papers p JOIN bookings b ON b.id = p.booking_id
       JOIN booking_more m ON m.page_id = b.page_id JOIN written_contracts w ON w.id = p.contract_id
       WHERE b.contact_id = ? AND m.template_id = ? AND w.status IN ('sent', 'signed') AND w.created_at > ?
       ORDER BY w.created_at DESC LIMIT 1`,
    )
    .pluck();
  const note = ctx.db.prepare('INSERT INTO booking_papers (booking_id, contract_id) VALUES (?, ?)');
  for (const b of due) {
    await attempt(b.title, async () => {
      const yearAgo = new Date(now.getTime() - 365 * DAY).toISOString();
      const had = known.get(b.contactId, b.templateId, yearAgo) as string | undefined;
      if (had !== undefined) {
        note.run(b.id, had);
        return;
      }
      const paper = createWrittenContract(ctx, {
        templateId: b.templateId,
        contactId: b.contactId,
      });
      try {
        await requestSignature(ctx, transport, { writtenContractId: paper.id }, fetchImpl);
      } catch (error) {
        deleteWrittenContract(ctx, paper.id);
        throw error;
      }
      note.run(b.id, paper.id);
      done.sent++;
    });
  }
  // Once a day in the last three days before the visit.
  const open = ctx.db
    .prepare(
      `SELECT b.id, b.contact_id AS contactId, b.title, b.starts_at AS startsAt, p.contract_id AS contractId,
         s.token, s.label
       FROM booking_papers p JOIN bookings b ON b.id = p.booking_id
       JOIN signature_requests s ON s.written_contract_id = p.contract_id AND s.status = 'waiting' AND s.expires_at > ?
       WHERE b.status = 'confirmed' AND b.starts_at BETWEEN ? AND ? AND s.created_at <= ?
         AND coalesce(p.reminded_at, '') <= ? ORDER BY b.starts_at`,
    )
    .all(
      timestamp(ctx),
      timestamp(ctx),
      new Date(now.getTime() + 3 * DAY).toISOString(),
      new Date(now.getTime() - DAY).toISOString(),
      new Date(now.getTime() - DAY).toISOString(),
    ) as (Due & { contractId: string; token: string; label: string })[];
  const asked = new Set<string>();
  for (const b of open) {
    if (asked.has(b.contractId)) continue;
    asked.add(b.contractId);
    await attempt(b.title, async () => {
      ctx.db
        .prepare('UPDATE booking_papers SET reminded_at = ? WHERE contract_id = ?')
        .run(timestamp(ctx), b.contractId);
      const when = formatBookingTime(b.startsAt, getSettings(ctx)?.timezone ?? 'UTC');
      await sendDocumentEmail(ctx, transport, {
        contactId: b.contactId,
        subject: `Before your visit, please sign: ${b.label}`,
        intro: [`Your ${b.title} is on ${when}. We still need your signature before it starts.`],
        table: { text: '', html: '' },
        outro: [{ label: 'Read and sign', url: `${relayPublicBaseUrl(conn)}/sign/${b.token}` }],
      });
      done.reminded++;
    });
  }
  return done;
}

/** For each booking that needs a paper: whether it is signed, and which one it is. */
export function bookingPapers(
  ctx: Ctx,
): Record<string, { contractId: string | null; signed: boolean }> {
  const rows = ctx.db
    .prepare(
      `SELECT b.id, p.contract_id AS contractId, w.status FROM bookings b
       JOIN booking_more m ON m.page_id = b.page_id AND m.template_id IS NOT NULL
       LEFT JOIN booking_papers p ON p.booking_id = b.id LEFT JOIN written_contracts w ON w.id = p.contract_id
       WHERE b.status = 'confirmed' AND b.ends_at > ? ORDER BY b.starts_at LIMIT 1000`,
    )
    .all(new Date(ctx.now().getTime() - DAY).toISOString()) as {
    id: string;
    contractId: string | null;
    status: string | null;
  }[];
  return Object.fromEntries(
    rows.map((r) => [r.id, { contractId: r.contractId, signed: r.status === 'signed' }]),
  );
}

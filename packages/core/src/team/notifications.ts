import type { Ctx } from '../crm/context.js';
import { formatMinutes } from '../service/time.js';

/**
 * Team notifications (like HubSpot's bell): the things someone on the team should hear about,
 * such as a new form enquiry, a reply, a won deal, a late ticket or an automation's
 * "Notify the team" step. Each person sees what concerns their own contacts and contacts
 * with no owner, and the ones since they last looked are marked new.
 */
export interface Notification {
  id: string;
  type: string;
  text: string;
  contactId: string | null;
  at: string;
  isNew: boolean;
}

/** "the email “Spring sale”" or "the page “Weddings”", for approval messages. */
const content = (p: Record<string, unknown>) =>
  `the ${p.kind === 'page' ? 'page' : 'email'} “${typeof p.name === 'string' ? p.name : ''}”`;

const text = (value: unknown, otherwise: string) => (typeof value === 'string' ? value : otherwise);

const WORDS: Record<string, (who: string, p: Record<string, unknown>) => string> = {
  'team.notified': (who, p) =>
    (typeof p.message === 'string' ? p.message.trim() : '') || `A note about ${who}`,
  'form.submitted': (who, p) =>
    `${who} filled in ${typeof p.formName === 'string' ? `“${p.formName}”` : 'a form'}`,
  'email.replied': (who) => `${who} replied to an email`,
  'chat.received': (who) => `${who} sent a chat message`,
  'sms.received': (who) => `${who} sent a text`,
  'booking.created': (who) => `${who} booked an appointment`,
  'booking.cancelled': (who) => `${who} cancelled an appointment`,
  'quote.accepted': (who) => `${who} accepted a quote`,
  'quote.declined': (who) => `${who} declined a quote`,
  'quote.approval_requested': (who, p) =>
    `${typeof p.by === 'string' ? p.by : 'Someone'} asks you to approve quote ${
      typeof p.number === 'string' ? p.number : ''
    }${who === 'Someone' ? '' : ` for ${who}`}`,
  'quote.approval_decided': (who, p) =>
    `Quote ${typeof p.number === 'string' ? p.number : ''}${who === 'Someone' ? '' : ` for ${who}`} was ${
      p.decision === 'approved' ? 'approved' : 'rejected'
    } by ${typeof p.by === 'string' ? p.by : 'an admin'}${
      typeof p.note === 'string' ? `: ${p.note}` : ''
    }`,
  'marketing.approval_requested': (_who, p) =>
    `${typeof p.by === 'string' ? p.by : 'Someone'} asks you to approve ${content(p)}`,
  'marketing.approval_decided': (_who, p) =>
    `${content(p).replace(/^./, (c) => c.toUpperCase())} was ${
      p.decision === 'approved' ? 'approved' : 'rejected'
    } by ${typeof p.by === 'string' ? p.by : 'an admin'}${
      typeof p.note === 'string' ? `: ${p.note}` : ''
    }`,
  'invoice.paid': (who) => `${who} paid an invoice`,
  'deal.won': (who) => `A deal with ${who} was won`,
  'deal.stuck': (_who, p) =>
    `“${typeof p.name === 'string' ? p.name : 'A deal'}” has been in ${
      typeof p.stage === 'string' ? p.stage : 'its stage'
    } for ${typeof p.days === 'number' ? String(p.days) : 'many'} days`,
  'ticket.created': (who) => `${who} opened a support ticket`,
  'ticket.sla_breached': (who) => `A ticket from ${who} is overdue`,
  'hours.low': (_who, p) =>
    `${typeof p.companyName === 'string' ? p.companyName : 'A company'} has ${
      typeof p.leftMinutes === 'number' ? formatMinutes(Math.max(p.leftMinutes, 0)) : 'few'
    } of prepaid hours left`,
  'workflow.failed': (who) => `An automation failed for ${who}`,
  'asset.renewal_due': (who, p) =>
    `${typeof p.name === 'string' ? p.name : 'Equipment'} for ${
      typeof p.for === 'string' ? p.for : who
    } runs out on ${typeof p.renewsOn === 'string' ? p.renewsOn : 'soon'}`,
  'contract.nearly_used': (who, p) =>
    `“${text(p.name, 'A contract')}” for ${text(p.for, who)} has ${
      typeof p.left !== 'number'
        ? 'little'
        : p.unit === 'hours'
          ? formatMinutes(p.left)
          : `${String(p.left)} ${p.left === 1 ? 'ticket' : 'tickets'}`
    } left for now`,
  'contract.ending': (who, p) =>
    `“${text(p.name, 'A contract')}” for ${text(p.for, who)} ends on ${text(p.endsOn, 'a day soon')}`,
  'stock.low': (_who, p) =>
    `${text(p.name, 'A product')} is running low: ${
      typeof p.onHand === 'number' ? String(p.onHand) : 'few'
    } left`,
  'change.approval_requested': (_who, p) =>
    `${text(p.by, 'Someone')} asks you to approve the change “${text(p.title, '')}”`,
  'change.approval_decided': (_who, p) =>
    `The change “${text(p.title, '')}” was ${
      p.decision === 'approved' ? 'approved' : 'rejected'
    } by ${text(p.by, 'an admin')}${typeof p.note === 'string' ? `: ${p.note}` : ''}`,
  'document.opened': (who, p) => `${who} opened the document “${text(p.name, '')}”`,
  'email.first_opened': (who, p) =>
    `${who} opened your email${typeof p.subject === 'string' ? ` “${p.subject}”` : ''}`,
  'email.first_clicked': (who, p) =>
    `${who} clicked a link in your email${typeof p.subject === 'string' ? ` “${p.subject}”` : ''}`,
  'webhook.disabled': (_who, p) =>
    `The webhook “${typeof p.name === 'string' ? p.name : 'unnamed'}” was turned off after 20 failed tries in a row. Check the address in Settings > Connections.`,
  'team.mentioned': (who, p) =>
    `${typeof p.by === 'string' ? p.by : 'Someone'} mentioned you${
      who === 'Someone' ? '' : ` about ${who}`
    }: ${typeof p.preview === 'string' ? p.preview : ''}`,
};
export const NOTIFY_TYPES = Object.keys(WORDS);

const seenKey = (userId: string) => `notifications_seen:${userId}`;

function lastSeen(ctx: Ctx, userId: string): string {
  const row = ctx.db
    .prepare('SELECT value FROM workspace_meta WHERE key = ?')
    .get(seenKey(userId)) as { value: string } | undefined;
  return row?.value ?? '';
}

export function listNotifications(
  ctx: Ctx,
  userId: string,
  limit = 50,
): { items: Notification[]; newCount: number } {
  const seen = lastSeen(ctx, userId);
  const types = NOTIFY_TYPES.map(() => '?').join(', ');
  // Mentions go only to the people named; approval asks to admins and owners, answers to
  // whoever asked; everything else to the contact's owner (or all).
  const mine = `(CASE WHEN e.type = 'team.mentioned'
      THEN EXISTS (SELECT 1 FROM json_each(e.properties, '$.userIds') WHERE value = @me)
      WHEN e.type IN ('quote.approval_requested', 'marketing.approval_requested', 'change.approval_requested')
      THEN EXISTS (SELECT 1 FROM users WHERE id = @me AND role IN ('owner', 'admin'))
      WHEN e.type IN ('quote.approval_decided', 'marketing.approval_decided', 'change.approval_decided')
      THEN json_extract(e.properties, '$.requestedBy') IS @me
      ELSE (c.id IS NULL OR c.owner_id IS NULL OR c.owner_id = @me) END)`;
  const rows = ctx.db
    .prepare(
      `SELECT e.id, e.type, e.contact_id, e.recorded_at, e.properties,
              trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS name, c.email
       FROM events e LEFT JOIN contacts c ON c.id = e.contact_id
       WHERE e.type IN (${types}) AND ${mine}
       ORDER BY e.recorded_at DESC, e.id DESC LIMIT ?`,
    )
    .all(...NOTIFY_TYPES, Math.min(Math.max(limit, 1), 200), { me: userId }) as {
    id: string;
    type: string;
    contact_id: string | null;
    recorded_at: string;
    properties: string;
    name: string | null;
    email: string | null;
  }[];
  const newCount = (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS n FROM events e LEFT JOIN contacts c ON c.id = e.contact_id
         WHERE e.type IN (${types}) AND ${mine} AND e.recorded_at > ?`,
      )
      .get(...NOTIFY_TYPES, seen, { me: userId }) as { n: number }
  ).n;
  return {
    newCount,
    items: rows.map((r) => {
      const who = r.name !== null && r.name !== '' ? r.name : (r.email ?? 'Someone');
      const words = WORDS[r.type] ?? (() => r.type);
      return {
        id: r.id,
        type: r.type,
        text: words(who, JSON.parse(r.properties) as Record<string, unknown>).slice(0, 300),
        contactId: r.contact_id,
        at: r.recorded_at,
        isNew: r.recorded_at > seen,
      };
    }),
  };
}

/** Marks everything up to now as seen for this person. */
export function markNotificationsSeen(ctx: Ctx, userId: string): void {
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    .run(seenKey(userId), ctx.now().toISOString());
}

import type { Ctx } from '../crm/context.js';
import { formatDate } from '../revenue/documents.js';
import { wallTime } from '../service/calendar.js';
import { formatMinutes } from '../service/time.js';
import { zoneOf } from './away.js';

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
  `the ${p.kind === 'page' ? 'page' : p.kind === 'post' ? 'social post' : 'email'} “${typeof p.name === 'string' ? p.name : ''}”`;

/** "3 Dec 2026, 09:00" in a time zone. */
function momentIn(iso: string, zone: string): string {
  const w = wallTime(new Date(iso), zone);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${formatDate(`${String(w.y)}-${two(w.m)}-${two(w.d)}`)}, ${two(w.h)}:${two(w.mi)}`;
}

const text = (value: unknown, otherwise: string) => (typeof value === 'string' ? value : otherwise);

const WORDS: Record<string, (who: string, p: Record<string, unknown>) => string> = {
  'team.notified': (who, p) =>
    (typeof p.message === 'string' ? p.message.trim() : '') || `A note about ${who}`,
  'form.submitted': (who, p) =>
    `${who} filled in ${typeof p.formName === 'string' ? `“${p.formName}”` : 'a form'}`,
  'email.replied': (who) => `${who} replied to an email`,
  'mail.assigned': (_who, p) => `${text(p.by, 'Someone')} gave you an email conversation to answer`,
  'mail.suspicious': (_who, p) =>
    `Be careful with an email from ${text(p.from, 'somebody')}. ${text(p.why, '')}`,
  'chat.received': (who) => `${who} sent a chat message`,
  'sms.received': (who) => `${who} sent a text`,
  'whatsapp.received': (who) => `${who} sent a WhatsApp message`,
  'facebook.received': (who) => `${who} sent a message on Facebook`,
  'facebook.commented': (who) => `${who} commented on Facebook`,
  'instagram.received': (who) => `${who} sent a message on Instagram`,
  'instagram.commented': (who) => `${who} commented on Instagram`,
  'telegram.received': (who) => `${who} sent a message on Telegram`,
  'lead.received': (who, p) => `${who} answered your advertisement form “${text(p.form, '')}”`,
  'booking.created': (who) => `${who} booked an appointment`,
  'booking.cancelled': (who) => `${who} cancelled an appointment`,
  'quote.opened': (who, p) => `${who} opened quote ${text(p.number, '')}: ${text(p.title, '')}`,
  'quote.accepted': (who) => `${who} accepted a quote`,
  'quote.declined': (who) => `${who} declined a quote`,
  'signature.signed': (who, p) => `${who} signed ${text(p.label, 'a document')}`,
  'signature.declined': (who, p) => `${who} declined to sign ${text(p.label, 'a document')}`,
  'signature.refused': (who, p) =>
    `${who} tried to sign ${text(p.label, 'a document')}, but it was not saved: ${text(p.reason, '')}`,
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
  'invoice.late_fee': (who, p) =>
    `A late fee for ${text(p.number, 'an invoice')} is on a draft invoice for ${who}`,
  'deal.renewed': (_who, p) => `SAM made the next deal: “${text(p.name, 'A deal')}”`,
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
  'company.signal': (_who, p) =>
    `${text(p.company, 'A company you watch')}: ${text(p.says, 'something changed')}`,
  'company.watch_stopped': (_who, p) =>
    `SAM stopped watching ${text(p.company, 'a company')}, because it did not work several times: ${text(p.reason, 'no answer')}`,
  'ads.warning': (_who, p) =>
    `Ads “${text(p.name, 'a campaign')}”: ${text(p.says, 'look at what they cost')}`,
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
  'form.file': (who, p) => `${who} sent the file “${text(p.name, '')}” with a form`,
  'portal.file': (who, p) => `${who} sent the file “${text(p.name, '')}” from their page`,
  'plan.step': (who, p) =>
    `${who === 'Someone' ? 'The buyer' : who} marked “${text(p.step, 'a step')}” as ${
      p.done === true ? 'done' : 'not done'
    } in the plan for “${text(p.deal, 'a deal')}”`,
  'document.opened': (who, p) => `${who} opened the document “${text(p.name, '')}”`,
  'email.first_opened': (who, p) =>
    `${who} opened your email${typeof p.subject === 'string' ? ` “${p.subject}”` : ''}`,
  'email.first_clicked': (who, p) =>
    `${who} clicked a link in your email${typeof p.subject === 'string' ? ` “${p.subject}”` : ''}`,
  'webhook.disabled': (_who, p) =>
    `The webhook “${typeof p.name === 'string' ? p.name : 'unnamed'}” was turned off after 20 failed tries in a row. Check the address in Settings > Connections.`,
  'logs.stopped': (_who, p) =>
    `Sending SAM’s log to “${text(p.name, 'a tool')}” stopped after about a day of failed tries. See Settings > Send logs.`,
  'pay_details.changed': (_who, p) =>
    `${text(p.by, 'Someone')} changed where customers pay to. It was ${text(p.before, 'nothing')}, and is now ${text(p.now, 'nothing')}. Not expected? Look at Money > Ways to pay now.`,
  'withdrawal.received': (_who, p) =>
    `${text(p.name, 'A customer')} withdraws from ${text(p.reference, 'a contract')}. See Money > Withdrawals.`,
  'data.locked': () =>
    'SAM’s data file is now locked. Write down the recovery code, or you could lose everything with this computer: Settings > Is my data safe on this Mac?',
  /** `dueText` is the due time in the reader's own time zone. */
  'task.reminder': (_who, p) =>
    `Reminder: “${text(p.title, 'a task')}”${typeof p.dueText === 'string' ? `, due ${p.dueText}` : ''}`,
  'number.unusual': (_who, p) =>
    `${text(p.label, 'A number')} ${p.direction === 'down' ? 'dropped' : 'jumped'} on ${text(p.day, 'one day')}: ${text(p.value, 'unusual')}. That weekday usually has about ${text(p.usual, 'another number')}`,
  'customer.waiting': (_who, p) =>
    `${text(p.name, 'A customer')} has waited ${typeof p.minutes === 'number' ? formatMinutes(p.minutes) : 'long'} for an answer`,
  'clock.forgotten': (_who, p) =>
    `${text(p.name, 'Someone')} is still clocked in. Forgot to clock out?`,
  'helper.accepted': (_who, p) =>
    `${text(p.name, 'A helper')} takes the visit “${text(p.title, '')}”`,
  'helper.declined': (_who, p) =>
    `${text(p.name, 'A helper')} can not do the visit “${text(p.title, '')}”. Ask someone else.`,
  'helper.finished': (_who, p) =>
    `${text(p.name, 'A helper')} finished the visit “${text(p.title, '')}”`,
  'open_copy.due': () =>
    'It is time for the yearly copy of your business that opens without SAM: Settings, Safe copies',
  'morning.check': (_who, p) => `This morning’s check: ${text(p.says, 'look at Settings')}`,
  'schedule.changed': (_who, p) => text(p.says, 'Your plan changed'),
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
  // A task's reminder goes to whoever does it. Mentions go only to the people named; approval asks to admins and owners, answers to
  // whoever asked; everything else to the contact's owner (or all).
  const mine = `(CASE WHEN e.type = 'team.mentioned'
      THEN EXISTS (SELECT 1 FROM json_each(e.properties, '$.userIds') WHERE value = @me)
      WHEN e.type IN ('quote.approval_requested', 'marketing.approval_requested', 'change.approval_requested', 'number.unusual', 'data.locked', 'pay_details.changed', 'morning.check', 'open_copy.due')
      THEN EXISTS (SELECT 1 FROM users u LEFT JOIN roles r ON r.id = u.custom_role_id
        WHERE u.id = @me AND (u.role IN ('owner', 'admin') OR r.permissions LIKE '%"configure"%'))
      WHEN e.type IN ('quote.approval_decided', 'marketing.approval_decided', 'change.approval_decided')
      THEN json_extract(e.properties, '$.requestedBy') IS @me
      WHEN e.type IN ('task.reminder', 'plan.step', 'mail.assigned', 'clock.forgotten', 'schedule.changed') AND json_extract(e.properties, '$.userId') IS NOT NULL
      THEN json_extract(e.properties, '$.userId') = @me
      ELSE (c.id IS NULL OR c.owner_id IS NULL OR c.owner_id = @me) END)`;
  const most = Math.trunc(Math.min(Math.max(limit, 1), 200));
  const latest = ctx.db.prepare(
    `SELECT e.id, e.type, e.contact_id, e.recorded_at, e.properties,
              trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')) AS name, c.email
       FROM events e LEFT JOIN contacts c ON c.id = e.contact_id
       WHERE e.type IN (${types}) AND e.recorded_at > ? AND ${mine}
       ORDER BY e.recorded_at DESC, e.id DESC LIMIT ?`,
  );
  const after = (since: string) =>
    latest.all(...NOTIFY_TYPES, since, most, { me: userId }) as {
      id: string;
      type: string;
      contact_id: string | null;
      recorded_at: string;
      properties: string;
      name: string | null;
      email: string | null;
    }[];
  // A busy business has enough in the last month; only a quiet one needs a look at everything.
  const month = after(new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString());
  const rows = month.length === most ? month : after('');
  const newCount = (
    ctx.db
      .prepare(
        // shortcut: counts to 1,000 and stops, as the menu asks on every move; nobody reads more
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM events e LEFT JOIN contacts c ON c.id = e.contact_id
         WHERE e.type IN (${types}) AND ${mine} AND e.recorded_at > ? LIMIT 1000)`,
      )
      .get(...NOTIFY_TYPES, seen, { me: userId }) as { n: number }
  ).n;
  const zone = zoneOf(ctx, userId);
  return {
    newCount,
    items: rows.map((r) => {
      const who = r.name !== null && r.name !== '' ? r.name : (r.email ?? 'Someone');
      const words = WORDS[r.type] ?? (() => r.type);
      const properties = JSON.parse(r.properties) as Record<string, unknown>;
      return {
        id: r.id,
        type: r.type,
        text: words(who, {
          ...properties,
          ...(typeof properties.dueAt === 'string'
            ? { dueText: momentIn(properties.dueAt, zone) }
            : {}),
        }).slice(0, 300),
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

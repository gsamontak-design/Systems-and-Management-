import { z } from 'zod';
import { assertToolOn } from '../ai/toolRules.js';
import type { AiTool, PreparedWrite } from '../ai/tools.js';
import { addNote, createTask } from '../crm/activities.js';
import { createCompany, getCompany, updateCompany, type Company } from '../crm/companies.js';
import { createContact, findContactByEmail, getContact, updateContact } from '../crm/contacts.js';
import type { Ctx } from '../crm/context.js';
import { listCustomFields } from '../crm/customFields.js';
import { getDeal, moveDeal, updateDeal } from '../crm/deals.js';
import { normalizeCompanyName, normalizePhone } from '../crm/normalize.js';
import { getStage } from '../crm/pipelines.js';
import { isSamError, SamError } from '../errors.js';
import { recordEvent } from '../events/events.js';
import { formatDate } from '../revenue/documents.js';
import { formatMoney } from '../revenue/money.js';
import { bookSlot, formatBookingTime, getBookingPage } from '../service/booking.js';
import { zonedTime } from '../service/calendar.js';
import { getSettings } from '../settings/settings.js';
import { getCallNote, updateCallNote } from './callNotes.js';

/**
 * The changes SAM proposes from calls, emails and its own checks. They are carried out through
 * the same waiting list and approval as every other AI change (ai/pending.ts), and undone the
 * same way (crm/aiUndo.ts). No AI is offered these as tools: SAM's own code fills them in,
 * after checking what the AI read against the text.
 */
const words = (max: number) => z.string().trim().min(1).max(max);
const day = z.iso.date();

/** The details a call, an email or a check can change, and what each is called. */
export const DETAILS = {
  contact: {
    firstName: 'first name',
    lastName: 'last name',
    email: 'email',
    phone: 'phone',
    company: 'company',
    jobTitle: 'job title',
    address: 'address',
    ownerId: 'owner',
  },
  company: { domain: 'website', industry: 'industry', ownerId: 'owner' },
  deal: {
    amount: 'amount',
    closeDate: 'close date',
    company: 'company',
    contactId: 'contact',
    ownerId: 'owner',
  },
} as const;
export type DetailRecord = keyof typeof DETAILS;

/** Job title and address are the business's own fields; these keys are taken to mean them. */
const OWN: Record<string, { keys: RegExp; key: string; label: string }> = {
  jobTitle: {
    keys: /^(?:job_?title|title|job|job_?role|role|position)$/,
    key: 'job_title',
    label: 'Job title',
  },
  address: {
    keys: /^(?:(?:street_|postal_|home_|work_)?address)$/,
    key: 'address',
    label: 'Address',
  },
};

/** The business's own contact field that holds the job title or address, or null. */
export function ownFieldKey(ctx: Ctx, detail: string): string | null {
  const own = OWN[detail];
  if (own === undefined) return null;
  return (
    listCustomFields(ctx, 'contact').find((f) => f.type === 'text' && own.keys.test(f.key))?.key ??
    null
  );
}
export const newOwnField = (detail: string) => {
  const own = OWN[detail];
  return own === undefined ? null : { key: own.key, label: own.label };
};

const nameOf = (c: { firstName: string | null; lastName: string | null; email: string | null }) =>
  [c.firstName, c.lastName].filter((x) => x !== null).join(' ') || (c.email ?? 'this contact');

/** The company people mean by this name, whatever its "Ltd" and capitals. */
export function companyNamed(ctx: Ctx, name: string): Company | null {
  const wanted = normalizeCompanyName(name);
  const rows = ctx.db
    .prepare('SELECT id, name FROM companies WHERE archived_at IS NULL ORDER BY id')
    .all() as { id: string; name: string }[];
  const hit = rows.find((r) => normalizeCompanyName(r.name) === wanted);
  return hit === undefined ? null : getCompany(ctx, hit.id);
}
const companyFor = (ctx: Ctx, name: string): string =>
  (companyNamed(ctx, name) ?? createCompany(ctx, { name })).id;

interface Detail {
  /** What it is now, as people read it. */
  now: string | null;
  /** The new value as people read it. */
  next: string;
  save: (ctx: Ctx) => void;
}

const userName = (ctx: Ctx, id: string | null) =>
  id === null
    ? null
    : ((ctx.db.prepare('SELECT name FROM users WHERE id = ?').pluck().get(id) as
        string | undefined) ?? null);

/** What one detail is now, and how to change it. */
export function readDetail(
  ctx: Ctx,
  type: DetailRecord,
  id: string,
  field: string,
  value: string,
): Detail & { recordName: string } {
  if (!(field in DETAILS[type])) throw new SamError('VALIDATION', 'SAM can’t change that detail');
  if (type === 'contact') {
    const c = getContact(ctx, id);
    const recordName = nameOf(c);
    const patch = (p: Parameters<typeof updateContact>[2]) => (x: Ctx) => {
      updateContact(x, id, p);
    };
    if (field === 'company') {
      return {
        recordName,
        now: c.companyId === null ? null : getCompany(ctx, c.companyId).name,
        next: companyNamed(ctx, value)?.name ?? `${value} (a new company)`,
        save: (x) => {
          updateContact(x, id, { companyId: companyFor(x, value) });
        },
      };
    }
    if (field === 'ownerId') {
      return {
        recordName,
        now: userName(ctx, c.ownerId),
        next: userName(ctx, value) ?? value,
        save: patch({ ownerId: value }),
      };
    }
    if (field === 'jobTitle' || field === 'address') {
      const key = ownFieldKey(ctx, field);
      if (key === null) {
        throw new SamError(
          'CONFLICT',
          `Contacts have no field for the ${DETAILS.contact[field]} yet. Add one under Contacts > Data quality.`,
        );
      }
      const old = c.custom[key];
      return {
        recordName,
        now: old === undefined ? null : String(old),
        next: value,
        save: patch({ custom: { [key]: value } }),
      };
    }
    return {
      recordName,
      now: c[field as 'firstName' | 'lastName' | 'email' | 'phone'],
      next: field === 'phone' ? (normalizePhone(value) ?? value) : value,
      save: patch({ [field]: value }),
    };
  }
  if (type === 'company') {
    const c = getCompany(ctx, id);
    const owner = field === 'ownerId';
    return {
      recordName: c.name,
      now: owner ? userName(ctx, c.ownerId) : c[field as 'domain' | 'industry'],
      next: owner ? (userName(ctx, value) ?? value) : value,
      save: (x) => {
        updateCompany(x, id, { [field]: value });
      },
    };
  }
  const d = getDeal(ctx, id);
  const recordName = d.name;
  if (field === 'amount') {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new SamError('VALIDATION', 'That is not an amount');
    }
    return {
      recordName,
      now: d.amountCents === null ? null : formatMoney(d.amountCents, d.currency),
      next: formatMoney(Math.round(amount * 100), d.currency),
      save: (x) => {
        updateDeal(x, id, { amount });
      },
    };
  }
  if (field === 'closeDate') {
    return {
      recordName,
      now: d.closeDate === null ? null : formatDate(d.closeDate),
      next: formatDate(day.parse(value)),
      save: (x) => {
        updateDeal(x, id, { closeDate: value });
      },
    };
  }
  if (field === 'company') {
    return {
      recordName,
      now: d.companyId === null ? null : getCompany(ctx, d.companyId).name,
      next: companyNamed(ctx, value)?.name ?? `${value} (a new company)`,
      save: (x) => {
        updateDeal(x, id, { companyId: companyFor(x, value) });
      },
    };
  }
  const owner = field === 'ownerId';
  return {
    recordName,
    now: owner
      ? userName(ctx, d.ownerId)
      : d.contactId === null
        ? null
        : nameOf(getContact(ctx, d.contactId)),
    next: owner ? (userName(ctx, value) ?? value) : nameOf(getContact(ctx, value)),
    save: (x) => {
      updateDeal(x, id, { [field]: value });
    },
  };
}

/** Midday on a date, where the business is. */
function noon(ctx: Ctx, date: string): string {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return zonedTime({ y, m, d, h: 12, mi: 0 }, getSettings(ctx)?.timezone ?? 'UTC').toISOString();
}

const define = <P extends z.ZodType>(
  name: string,
  params: P,
  run: (ctx: Ctx, p: z.output<P>) => PreparedWrite,
): AiTool => {
  const tool: AiTool<P> = { name, description: '', kind: 'write', params, run };
  return tool;
};

/** Who a note is about, for what gets made because of it. */
function aboutOf(ctx: Ctx, noteId: string) {
  const { contactId, companyId, dealId } = getCallNote(ctx, noteId);
  return {
    ...(contactId === null ? {} : { contactId }),
    ...(companyId === null ? {} : { companyId }),
    ...(dealId === null ? {} : { dealId }),
  };
}

const short = (text: string, max = 80) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

const TOOLS: AiTool[] = [
  define(
    'call_contact',
    z
      .object({
        note: words(100),
        /** Someone who is a contact already. */
        contact: words(100).optional(),
        firstName: words(100).optional(),
        lastName: words(100).optional(),
        email: z.email().optional(),
        phone: words(40).optional(),
        company: words(200).optional(),
        jobTitle: words(200).optional(),
        address: words(300).optional(),
      })
      .strict(),
    (ctx, p) => {
      const note = getCallNote(ctx, p.note);
      if (note.contactId !== null) {
        throw new SamError('CONFLICT', `These notes are already about ${note.contactName ?? ''}`);
      }
      if (p.contact !== undefined) {
        const known = getContact(ctx, p.contact);
        return {
          summary: `Put these notes with ${nameOf(known)}`,
          apply: (x) => updateCallNote(x, note.id, { contactId: known.id }).contactId,
        };
      }
      assertToolOn(ctx, 'create_contact');
      if (p.firstName === undefined && p.email === undefined && p.phone === undefined) {
        throw new SamError('VALIDATION', 'Give at least a name, an email or a phone number');
      }
      if (p.email !== undefined && findContactByEmail(ctx, p.email) !== null) {
        throw new SamError('CONFLICT', `${p.email} is already a contact`);
      }
      const own = Object.fromEntries(
        (['jobTitle', 'address'] as const).flatMap((detail) => {
          const key = ownFieldKey(ctx, detail);
          const value = p[detail];
          return key === null || value === undefined ? [] : [[key, value]];
        }),
      );
      const who = [p.firstName, p.lastName].filter((x) => x !== undefined).join(' ');
      // Only what will really be saved: the business may have no field for a job or address.
      const details = [who, ...Object.values(own), p.email, p.phone].filter(
        (x) => x !== undefined && x !== '',
      );
      return {
        summary: `Add contact ${details.join(', ')}${p.company === undefined ? '' : ` at ${p.company}`}`,
        apply: (x) => {
          const made = createContact(x, {
            source: 'call notes',
            ...(p.firstName === undefined ? {} : { firstName: p.firstName }),
            ...(p.lastName === undefined ? {} : { lastName: p.lastName }),
            ...(p.email === undefined ? {} : { email: p.email }),
            ...(p.phone === undefined ? {} : { phone: p.phone }),
            ...(p.company === undefined ? {} : { companyId: companyFor(x, p.company) }),
            ...(note.createdBy === null ? {} : { ownerId: note.createdBy }),
            ...(Object.keys(own).length === 0 ? {} : { custom: own }),
          });
          updateCallNote(x, note.id, { contactId: made.id });
          return made.id;
        },
      };
    },
  ),
  define('call_summary', z.object({ note: words(100), text: words(5000) }).strict(), (ctx, p) => {
    assertToolOn(ctx, 'add_note');
    return {
      summary: `Save the summary as a note: “${short(p.text)}”`,
      apply: (x) => {
        const about = aboutOf(x, p.note);
        if (Object.keys(about).length === 0) {
          throw new SamError('CONFLICT', 'Say first who the notes are about');
        }
        return addNote(x, { body: p.text, ...about }).id;
      },
    };
  }),
  define(
    'call_task',
    z.object({ note: words(100), title: words(200), due: day.optional() }).strict(),
    (ctx, p) => {
      assertToolOn(ctx, 'create_task');
      const { createdBy } = getCallNote(ctx, p.note);
      const due = p.due === undefined ? null : noon(ctx, p.due);
      return {
        summary: `Create task “${p.title}”${p.due === undefined ? '' : `, due ${formatDate(p.due)}`}`,
        apply: (x) =>
          createTask(x, {
            title: p.title,
            ...aboutOf(x, p.note),
            ...(due === null ? {} : { dueAt: due, remindAt: due }),
            ...(createdBy === null ? {} : { ownerId: createdBy }),
          }).id,
      };
    },
  ),
  define(
    'call_booking',
    z.object({ note: words(100), page: words(100), start: z.iso.datetime() }).strict(),
    (ctx, p) => {
      const note = getCallNote(ctx, p.note);
      const contact = note.contactId === null ? null : getContact(ctx, note.contactId);
      const { title, id: page } = getBookingPage(ctx, p.page);
      const email = contact?.email ?? null;
      if (contact === null || email === null) {
        throw new SamError('CONFLICT', 'A booking needs a contact with an email address');
      }
      const when = formatBookingTime(p.start, getSettings(ctx)?.timezone ?? 'UTC');
      return {
        summary: `Book ${title} for ${nameOf(contact)}, ${when}`,
        apply: (x) =>
          bookSlot(x, { page, start: p.start, name: nameOf(contact), email, note: note.title }).id,
      };
    },
  ),
  define(
    'save_detail',
    z
      .object({
        type: z.enum(['contact', 'company', 'deal']),
        id: words(100),
        field: words(40),
        value: words(300),
        /** What it was when this was proposed: a person's later change is never undone by it. */
        was: z.string().nullable(),
      })
      .strict(),
    (ctx, p) => {
      if (p.type === 'contact') assertToolOn(ctx, 'update_contact');
      const d = readDetail(ctx, p.type, p.id, p.field, p.value);
      const label = (DETAILS[p.type] as Record<string, string>)[p.field] ?? p.field;
      if (d.now === d.next) {
        throw new SamError('CONFLICT', `The ${label} of ${d.recordName} is already ${d.next}`);
      }
      if (d.now !== p.was) {
        throw new SamError(
          'CONFLICT',
          `The ${label} of ${d.recordName} was changed since, to ${d.now ?? 'nothing'}`,
        );
      }
      return {
        summary:
          d.now === null
            ? `${d.recordName}: add the ${label} ${d.next}`
            : `${d.recordName}: change the ${label} from ${d.now} to ${d.next}`,
        apply: (x) => {
          d.save(x);
          return p.id;
        },
      };
    },
  ),
  define(
    'move_deal_on',
    z
      .object({
        id: words(100),
        stage: words(100),
        /** The stage it was in: once moved by hand, this no longer applies. */
        from: words(100),
        why: words(600),
        contact: words(100).optional(),
      })
      .strict(),
    (ctx, p) => {
      const deal = getDeal(ctx, p.id);
      const stage = getStage(ctx, p.stage);
      if (deal.stageId !== p.from) {
        throw new SamError('CONFLICT', `${deal.name} was moved to another stage since`);
      }
      return {
        summary: `Move the deal ${deal.name} from ${getStage(ctx, p.from).name} to ${stage.name}`,
        apply: (x) => {
          moveDeal(x, deal.id, stage.id);
          recordEvent(x, {
            type: 'deal.progress_noticed',
            dealId: deal.id,
            ...(p.contact === undefined ? {} : { contactId: p.contact }),
            source: 'system',
            properties: { stage: stage.name, reason: p.why },
          });
          return deal.id;
        },
      };
    },
  ),
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
export const suggestionTool = (name: string): AiTool | undefined => BY_NAME.get(name);

/** What a change would do now, or null when it no longer makes sense. */
export function describeChange(ctx: Ctx, name: string, args: unknown): string | null {
  const tool = suggestionTool(name);
  if (tool === undefined) return null;
  try {
    return (tool.run(ctx, tool.params.parse(args)) as PreparedWrite).summary;
  } catch (error) {
    if (isSamError(error)) return null;
    throw error;
  }
}

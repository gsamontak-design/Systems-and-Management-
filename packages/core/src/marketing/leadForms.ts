import { z } from 'zod';
import { subscribe } from '../channels/consent.js';
import { row, rowsOf, text, type Row } from '../connections/outsideCall.js';
import { flagMissingDetails } from '../crm/arrivals.js';
import { createContact, findContactByEmail, updateContact, type Contact } from '../crm/contacts.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { normalizeEmail, normalizePhone } from '../crm/normalize.js';
import { notFound, parseInput } from '../crm/validation.js';
import { isSamError, SamError } from '../errors.js';
import { recordEvent, type SamEvent } from '../events/events.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { randomToken, safeEqual } from '../security/secrets.js';
import { getCampaign } from './campaigns.js';
import { accountRow, connected, graph, type SocialDeps } from './socialNetworks.js';

/**
 * Forms inside advertisements. Google sends each answer to the business's own webhook address
 * (through the relay, or straight here), with a key that only it and SAM know. Meta doesn't:
 * SAM asks for new answers with the Page's key. Each answer becomes a contact that remembers
 * the form and the campaign. Nobody gets marketing email from this unless the form itself
 * asked for it and they gave the answer that means yes.
 */
export interface LeadForm {
  id: string;
  source: 'google' | 'meta';
  name: string;
  campaignId: string | null;
  /** The question that asks for marketing email, the answer that means yes, and its words. */
  consentQuestion: string | null;
  consentAnswer: string | null;
  consentText: string | null;
  checkedAt: string | null;
  problem: string | null;
  testedAt: string | null;
  leads: number;
  /** Questions seen in answers so far, to choose the consent question from. */
  questions: string[];
}

interface LeadFormRow {
  id: string;
  source: 'google' | 'meta';
  name: string;
  remote_id: string | null;
  campaign_id: string | null;
  consent_question: string | null;
  consent_answer: string | null;
  consent_text: string | null;
  read_to: string | null;
  checked_at: string | null;
  problem: string | null;
  tested_at: string | null;
  created_at: string;
}

const keyName = (id: string) => `app:lead-form:${id}`;

export function findLeadForm(ctx: Ctx, id: string): LeadFormRow | null {
  return (
    (ctx.db.prepare('SELECT * FROM lead_forms WHERE id = ?').get(id) as LeadFormRow | undefined) ??
    null
  );
}

function leadFormRow(ctx: Ctx, id: string): LeadFormRow {
  const found = findLeadForm(ctx, id);
  if (found === null) throw notFound('Lead form', id);
  return found;
}

export function listLeadForms(ctx: Ctx): LeadForm[] {
  const rows = ctx.db.prepare('SELECT * FROM lead_forms ORDER BY name, id').all() as LeadFormRow[];
  const counts = new Map(
    ctx.db
      .prepare(
        `SELECT json_extract(properties, '$.formId'), count(*) FROM events
         WHERE type = 'lead.received' GROUP BY 1`,
      )
      .raw()
      .all() as [string, number][],
  );
  const answers = ctx.db
    .prepare(
      `SELECT properties FROM events WHERE type IN ('lead.received', 'lead.tested')
         AND json_extract(properties, '$.formId') = ? ORDER BY id DESC LIMIT 20`,
    )
    .pluck();
  return rows.map((r) => ({
    ...{ id: r.id, source: r.source, name: r.name, campaignId: r.campaign_id },
    ...{ consentQuestion: r.consent_question, consentAnswer: r.consent_answer },
    ...{ consentText: r.consent_text, checkedAt: r.checked_at, problem: r.problem },
    testedAt: r.tested_at,
    leads: counts.get(r.id) ?? 0,
    questions: [
      ...new Set(
        (answers.all(r.id) as string[]).flatMap((p) =>
          Object.keys(row((JSON.parse(p) as Row).answers)),
        ),
      ),
    ],
  }));
}

const saveSchema = z
  .object({
    name: z.string().trim().min(1, 'give the form a name').max(100),
    campaignId: z.string().nullable(),
    consent: z
      .object({
        question: z.string().trim().min(1).max(300),
        answer: z.string().trim().min(1, 'say which answer means yes').max(300),
        text: z.string().trim().min(10, 'copy the words people see next to it').max(2000),
      })
      .strict()
      .nullable(),
  })
  .strict();

/** Adds a Google form. The key is shown once, to paste at Google next to the address. */
export function addGoogleLeadForm(
  ctx: Ctx,
  input: { name: string; campaignId?: string | null },
): { form: LeadForm; key: string } {
  const v = parseInput(
    saveSchema.pick({ name: true }).extend({ campaignId: z.string().nullable().default(null) }),
    input,
    'lead form',
  );
  if (v.campaignId !== null) getCampaign(ctx, v.campaignId);
  const id = ctx.newId();
  // Google takes at most 50 characters.
  const key = randomToken(24);
  ctx.db.transaction(() => {
    ctx.db
      .prepare(
        "INSERT INTO lead_forms (id, source, name, campaign_id, created_at) VALUES (?, 'google', ?, ?, ?)",
      )
      .run(id, v.name, v.campaignId, timestamp(ctx));
    saveSecret(ctx, keyName(id), key);
  })();
  return { form: getLeadForm(ctx, id), key };
}

export function getLeadForm(ctx: Ctx, id: string): LeadForm {
  const found = listLeadForms(ctx).find((f) => f.id === id);
  if (found === undefined) throw notFound('Lead form', id);
  return found;
}

export function updateLeadForm(ctx: Ctx, id: string, input: z.input<typeof saveSchema>): LeadForm {
  leadFormRow(ctx, id);
  const v = parseInput(saveSchema, input, 'lead form');
  if (v.campaignId !== null) getCampaign(ctx, v.campaignId);
  ctx.db
    .prepare(
      `UPDATE lead_forms SET name = ?, campaign_id = ?, consent_question = ?, consent_answer = ?,
         consent_text = ? WHERE id = ?`,
    )
    .run(
      ...[v.name, v.campaignId, v.consent?.question ?? null, v.consent?.answer ?? null],
      ...[v.consent?.text ?? null, id],
    );
  return getLeadForm(ctx, id);
}

/** Stops taking answers of a form. The contacts it brought stay. */
export function removeLeadForm(ctx: Ctx, id: string): void {
  leadFormRow(ctx, id);
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM lead_forms WHERE id = ?').run(id);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(keyName(id));
  })();
}

interface Lead {
  /** The service's own number of this answer, so it is saved once. */
  id: string;
  at: string;
  answers: Record<string, string>;
  campaign: string | null;
  test: boolean;
}

/** The questions both services ask by these names, whatever language the form is in. */
const pick = (answers: Record<string, string>, ...names: string[]): string => {
  const found = Object.entries(answers).find(
    ([k, v]) => names.includes(k.toLowerCase()) && v !== '',
  );
  return found?.[1] ?? '';
};

/** Tries a detail that may not fit, like an odd phone number: then it stays with the answers. */
function fitting<T>(attempt: () => T, otherwise: () => T): T {
  try {
    return attempt();
  } catch (error) {
    if (!isSamError(error, 'VALIDATION')) throw error;
    return otherwise();
  }
}

function contactOf(ctx: Ctx, form: LeadFormRow, lead: Lead): Contact {
  const { answers } = lead;
  const email = normalizeEmail(pick(answers, 'email', 'work_email'));
  const phone = normalizePhone(pick(answers, 'phone_number', 'work_phone'));
  const [first = '', ...rest] = pick(answers, 'full_name').split(/\s+/);
  const details = Object.fromEntries(
    Object.entries({
      firstName: pick(answers, 'first_name') || first,
      lastName: pick(answers, 'last_name') || rest.join(' '),
      phone: phone ?? '',
    })
      .map(([k, v]) => [k, v.slice(0, 100)] as const)
      .filter(([, v]) => v !== ''),
  );
  const known = email === null ? null : findContactByEmail(ctx, email);
  if (known !== null) {
    // Fills in what was not known; what the business wrote itself stays.
    const news = Object.fromEntries(
      Object.entries(details).filter(
        ([k]) => known[k as 'firstName' | 'lastName' | 'phone'] === null,
      ),
    );
    return fitting(
      () => updateContact(ctx, known.id, news),
      () => known,
    );
  }
  const base = {
    ...(email === null ? {} : { email }),
    source:
      `${form.source === 'google' ? 'Google' : 'Facebook and Instagram'} lead form: ${form.name}`.slice(
        0,
        100,
      ),
  };
  const named = 'firstName' in details || email !== null ? {} : { firstName: 'Someone' };
  const contact = fitting(
    () => createContact(ctx, { ...base, ...named, ...details }, { arrival: true }),
    () => createContact(ctx, { ...base, firstName: 'Someone' }, { arrival: true }),
  );
  flagMissingDetails(ctx, contact.id);
  return contact;
}

/** Saves one answer: once, as a contact with where it came from, or as a test. */
function takeLead(ctx: Ctx, form: LeadFormRow, lead: Lead): SamEvent {
  const about = { formId: form.id, form: form.name, answers: lead.answers };
  return ctx.db.transaction(() => {
    if (lead.test) {
      ctx.db
        .prepare('UPDATE lead_forms SET tested_at = ? WHERE id = ?')
        .run(timestamp(ctx), form.id);
      return recordEvent(ctx, {
        ...{ type: 'lead.tested', anonymousId: `lead-form:${form.id}`, source: 'api' as const },
        properties: about,
      });
    }
    const key = `lead:${form.source}:${lead.id}`;
    const before = ctx.db
      .prepare('SELECT contact_id FROM events WHERE idempotency_key = ?')
      .pluck()
      .get(key) as string | null | undefined;
    const contactId = before ?? contactOf(ctx, form, lead).id;
    const agreed =
      form.consent_question !== null &&
      lead.answers[form.consent_question]?.trim().toLowerCase() ===
        form.consent_answer?.toLowerCase();
    if (agreed && before === undefined) {
      fitting(
        () => {
          subscribe(ctx, contactId, {
            ...{ channel: 'email', basis: 'consent' },
            source: `lead form: ${form.name}`,
          });
        },
        () => undefined,
      );
    }
    const campaign = form.campaign_id === null ? null : getCampaign(ctx, form.campaign_id);
    const at = Date.parse(lead.at);
    return recordEvent(ctx, {
      ...{ type: 'lead.received', contactId, source: 'api' as const, idempotencyKey: key },
      occurredAt: new Date(
        Number.isNaN(at) ? ctx.now() : Math.min(at, ctx.now().getTime()),
      ).toISOString(),
      properties: {
        ...about,
        from: form.source,
        campaign: campaign?.name ?? lead.campaign,
        consent: agreed,
        // Exactly what they were asked, kept with their answer.
        ...(form.consent_text === null ? {} : { consentText: form.consent_text }),
        ...(campaign === null ? {} : { utm: { campaign: campaign.tag, source: form.source } }),
      },
    });
  })();
}

const googleLead = z.object({
  lead_id: z.string().min(1).max(500),
  google_key: z.string(),
  campaign_id: z.union([z.number(), z.string()]).optional(),
  is_test: z.boolean().optional(),
  user_column_data: z
    .array(
      z.object({
        column_id: z.string().max(300).optional(),
        column_name: z.string().max(300).optional(),
        string_value: z.string().optional(),
      }),
    )
    .max(200),
});

/**
 * One answer of a Google form, as Google sends it to the form's own address. New fields it
 * adds are ignored, as it asks. Without the right key nothing is read or saved.
 */
export function receiveGoogleLead(
  ctx: Ctx,
  form: LeadFormRow,
  body: string | Buffer,
  at?: Date,
): SamEvent {
  let sent: unknown;
  try {
    sent = JSON.parse(body.toString());
  } catch {
    sent = null;
  }
  const key = readSecret(ctx, keyName(form.id));
  const said = row(sent).google_key;
  if (
    form.source !== 'google' ||
    key === null ||
    typeof said !== 'string' ||
    !safeEqual(said, key)
  ) {
    throw new SamError('UNAUTHORIZED', 'The key of this lead form is not right');
  }
  const parsed = googleLead.safeParse(sent);
  if (!parsed.success) throw new SamError('VALIDATION', 'Google sent a lead SAM cannot read');
  const v = parsed.data;
  const answers: Record<string, string> = {};
  for (const c of v.user_column_data) {
    const name = c.column_id ?? c.column_name;
    if (name !== undefined && name !== '') answers[name] = (c.string_value ?? '').slice(0, 2000);
  }
  return takeLead(ctx, form, {
    ...{ id: v.lead_id, answers, test: v.is_test === true },
    at: (at ?? ctx.now()).toISOString(),
    campaign: v.campaign_id === undefined ? null : `Google campaign ${String(v.campaign_id)}`,
  });
}

// ---- Meta ----

/** The lead forms of the connected Page, to choose from. */
export async function metaLeadForms(
  ctx: Ctx,
  deps: SocialDeps = {},
): Promise<{ id: string; name: string; added: boolean }[]> {
  const page = connected(ctx, 'facebook');
  const found = await graph(
    page.key,
    `${page.account_id}/leadgen_forms?fields=id,name,status&limit=100`,
    {},
    deps,
  );
  const have = new Set(ctx.db.prepare('SELECT remote_id FROM lead_forms').pluck().all());
  return rowsOf(found.data).flatMap((f) => {
    const id = text(f.id);
    return id === null || !/^\d{1,30}$/.test(id)
      ? []
      : [{ id, name: (text(f.name) ?? 'Form').slice(0, 100), added: have.has(id) }];
  });
}

/** Starts reading one of the Page's forms: answers from now on. */
export async function addMetaLeadForm(
  ctx: Ctx,
  remoteId: string,
  deps: SocialDeps = {},
): Promise<LeadForm> {
  const form = (await metaLeadForms(ctx, deps)).find((f) => f.id === remoteId);
  if (form === undefined) throw new SamError('NOT_FOUND', 'The Page has no such form any more');
  if (form.added) throw new SamError('CONFLICT', 'SAM reads this form already');
  const id = ctx.newId();
  ctx.db
    .prepare(
      "INSERT INTO lead_forms (id, source, name, remote_id, created_at) VALUES (?, 'meta', ?, ?, ?)",
    )
    .run(id, form.name, form.id, timestamp(ctx));
  return getLeadForm(ctx, id);
}

/** shortcut: 20,000 new answers in one look, then it says so; ask in time slices if that happens. */
const MAX_PAGES = 200;
/** After trouble with a form it is left alone this long. */
const BACK_OFF = 10 * 60_000;

async function readMetaForm(
  ctx: Ctx,
  form: LeadFormRow,
  key: string,
  deps: SocialDeps,
): Promise<number> {
  const from = form.read_to ?? form.created_at;
  // Leads of the same second are asked for again, and saved once.
  const newer = [
    {
      field: 'time_created',
      operator: 'GREATER_THAN',
      value: Math.floor(Date.parse(from) / 1000) - 1,
    },
  ];
  const ask =
    `${form.remote_id ?? ''}/leads?limit=100&filtering=${encodeURIComponent(JSON.stringify(newer))}` +
    '&fields=id,created_time,campaign_name,field_data,custom_disclaimer_responses';
  const leads: Lead[] = [];
  let after: string | null = '';
  for (let page = 0; page < MAX_PAGES && after !== null; page++) {
    const more: string = after === '' ? '' : `&after=${encodeURIComponent(after)}`;
    const found: Row = await graph(key, `${ask}${more}`, {}, deps);
    for (const l of rowsOf(found.data)) {
      const id = text(l.id);
      const at = Date.parse(text(l.created_time) ?? '');
      if (id === null || Number.isNaN(at) || at < Date.parse(form.created_at)) continue;
      const answers: Record<string, string> = {};
      for (const f of rowsOf(l.field_data)) {
        const name = text(f.name);
        const values = Array.isArray(f.values) ? f.values.filter((v) => typeof v === 'string') : [];
        if (name !== null) answers[name.slice(0, 300)] = values.join(', ').slice(0, 2000);
      }
      // Tick boxes next to the business's own legal text.
      for (const box of rowsOf(l.custom_disclaimer_responses)) {
        const name = text(box.checkbox_key);
        const ticked = ['1', 'true', 1, true].includes(box.is_checked as string);
        if (name !== null) answers[name.slice(0, 300)] = ticked ? 'Yes' : 'No';
      }
      leads.push({
        ...{ id, answers, at: new Date(at).toISOString(), campaign: text(l.campaign_name) },
        // What Meta's own testing tool fills in.
        test: Object.values(answers).some((v) => v.startsWith('<test lead:')),
      });
    }
    const paging = row(found.paging);
    after = text(paging.next) === null ? null : text(row(paging.cursors).after);
  }
  const taken = ctx.db.transaction(() => {
    // Removed while Meta answered: then nothing of it is kept.
    const still = findLeadForm(ctx, form.id);
    if (still === null) return 0;
    const count = () =>
      ctx.db
        .prepare("SELECT count(*) FROM events WHERE type = 'lead.received'")
        .pluck()
        .get() as number;
    const before = count();
    leads.sort((a, b) => a.at.localeCompare(b.at));
    for (const lead of leads) takeLead(ctx, still, lead);
    // With more pages waiting, the older ones would be skipped: stay where it was.
    const last = leads.at(-1);
    if (last !== undefined && after === null) {
      ctx.db.prepare('UPDATE lead_forms SET read_to = ? WHERE id = ?').run(last.at, form.id);
    }
    return count() - before;
  })();
  if (after !== null) {
    throw new SamError(
      'CONFLICT',
      'More than 20,000 new answers are waiting. SAM took the newest; download the older ones from Meta and import them.',
    );
  }
  return taken;
}

export const readsMetaLeads = (ctx: Ctx): boolean =>
  accountRow(ctx, 'facebook') !== null &&
  ctx.db.prepare("SELECT 1 FROM lead_forms WHERE source = 'meta' LIMIT 1").get() !== undefined;

/** Collects new answers of the Page's forms. One form with a problem doesn't stop the others. */
export async function checkMetaLeads(ctx: Ctx, deps: SocialDeps = {}): Promise<number> {
  let taken = 0;
  const forms = ctx.db
    .prepare("SELECT * FROM lead_forms WHERE source = 'meta'")
    .all() as LeadFormRow[];
  for (const form of forms) {
    if (
      form.problem !== null &&
      form.checked_at !== null &&
      ctx.now().getTime() - Date.parse(form.checked_at) < BACK_OFF
    ) {
      continue;
    }
    let problem: string | null = null;
    try {
      taken += await readMetaForm(ctx, form, connected(ctx, 'facebook').key, deps);
    } catch (error) {
      if (!(error instanceof SamError)) throw error;
      problem = error.message;
    }
    ctx.db
      .prepare('UPDATE lead_forms SET checked_at = ?, problem = ? WHERE id = ?')
      .run(timestamp(ctx), problem, form.id);
  }
  return taken;
}

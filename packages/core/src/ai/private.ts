import { z } from 'zod';
import type { Ctx } from '../crm/context.js';
import { listCustomFields, OBJECT_TABLES, OBJECT_TYPES } from '../crm/customFields.js';
import { listObjects } from '../crm/customObjects.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { assertNotAboutSealed } from '../security/sealed.js';
import { isCardNumber } from '../util/isCardNumber.js';
import { isIban } from '../util/isIban.js';
import type { ChatModel } from './model.js';

/**
 * Private details never reach an AI: card numbers, bank details and government ids (always),
 * and the fields the owner marks as private. They are blanked out of every text on its way
 * to the model (`privately`) or to an AI app outside SAM, whoever asks and whatever the text
 * came from: a record, a customer's message, or the question itself.
 */
const KEY = 'ai_private_fields';

export interface PrivacyField {
  /** e.g. "contact:shoe", or "contact:@phone" for a field every contact has. */
  id: string;
  /** e.g. "Contact: Shoe size". */
  label: string;
  /** Marked by the owner: the AI never sees it. */
  private: boolean;
}

interface Source {
  id: string;
  label: string;
  name: string;
  /** Its name in what the AI reads. */
  key: string;
  type: string;
  /** Finds the values that appear in a text. */
  sql: string;
  params: string[];
}

const values = (value: string, table: string, where = '1') =>
  `SELECT DISTINCT CAST(${value} AS TEXT) AS v FROM ${table}
   WHERE ${where} AND ${value} IS NOT NULL AND length(CAST(${value} AS TEXT)) >= ?
     AND instr(lower(?), lower(CAST(${value} AS TEXT))) > 0`;

function sources(ctx: Ctx): Source[] {
  const kind = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  return [
    {
      id: 'contact:@phone',
      label: 'Contact: Phone',
      name: 'Phone',
      key: 'phone',
      type: 'text',
      sql: values('phone', 'contacts'),
      params: [],
    },
    ...OBJECT_TYPES.flatMap((t) =>
      listCustomFields(ctx, t).map((f) => ({
        id: `${t}:${f.key}`,
        label: `${kind(t)}: ${f.label}`,
        name: f.label,
        key: f.key,
        type: f.type,
        // Keys are checked when a field is made: small letters, digits and _ only.
        sql: values(`json_extract(custom, '$.${f.key}')`, OBJECT_TABLES[t]),
        params: [],
      })),
    ),
    ...listObjects(ctx).flatMap((o) =>
      o.fields.map((f) => ({
        id: `${o.key}:${f.key}`,
        label: `${o.label}: ${f.label}`,
        name: f.label,
        key: f.key,
        type: f.type,
        sql: values(`json_extract(data, '$.${f.key}')`, 'custom_records', 'object_id = ?'),
        params: [o.id],
      })),
    ),
  ];
}

function marked(ctx: Ctx): Set<string> {
  const row = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(KEY) as
    { value: string } | undefined;
  return new Set(row === undefined ? [] : (JSON.parse(row.value) as string[]));
}

/** Every field that can be kept from the AI, and which ones are. */
export function aiPrivacyFields(ctx: Ctx): PrivacyField[] {
  const on = marked(ctx);
  return sources(ctx).map((s) => ({ id: s.id, label: s.label, private: on.has(s.id) }));
}

/** Marks which fields the AI never sees (the whole list each time). */
export function setAiPrivateFields(ctx: Ctx, ids: string[]): PrivacyField[] {
  const wanted = parseInput(z.array(z.string()).max(1000), ids, 'private fields');
  const known = new Set(sources(ctx).map((s) => s.id));
  if (wanted.some((id) => !known.has(id))) {
    throw new SamError('VALIDATION', 'One of those fields is gone; open the page again');
  }
  ctx.db
    .prepare(
      'INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )
    .run(KEY, JSON.stringify(wanted));
  return aiPrivacyFields(ctx);
}

const CARD = /(?<![\w+.-])\d(?:[ -]?\d){12,18}(?![\w])/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}(?![A-Z0-9])/gi;
const CARD_CODE = /\b(cvv2?|cvc2?|card security code)([\s"':=#-]*(?:is )?)\d{3,4}\b/gi;
const SORT_CODE = /\b\d{2}[- ]\d{2}[- ]\d{2}([\s,;/]+)\d{8}\b/g;
/** Numbers with a tell-tale shape: US social security, UK National Insurance, Aadhaar, PAN. */
const IDS =
  /\b(?!000|666|9\d\d)\d{3}-\d{2}-\d{4}\b|\b(?!BG|GB|KN|NK|NT|TN|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b|(?<![\d+] ?)\b[2-9]\d{3} \d{4} \d{4}\b(?! ?\d)|\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/g;
/** A number said to be one: "passport number: 123456789", "sort code 12-34-56". */
const LABELLED =
  /\b(bank account|account|acct|a\/c|routing|sort code|iban|passport|national insurance|social security|ssn|aadhaar|aadhar|tax id|tin|driver'?s licen[cs]e|driving licen[cs]e|id card|national id|nhs|medicare)((?: ?(?:number|num|no|nr|code|card|id|ref))?[\s"':=#.-]*(?:is )?)([A-Z]{0,3}[ -]?\d[\dA-Z]*(?:[ -]\d[\dA-Z]*)*)/gi;
const BANK = /account|acct|a\/c|routing|sort|iban/i;
const DATE = /^\d{4}-\d{2}-\d{2}|^\d{1,2}[/ -]\d{1,2}[/ -]\d{4}$/;

/** The longest start of `text`, cut at a gap, that passes; or null. */
function longest(text: string, ok: (t: string) => boolean): string | null {
  for (let t = text; t !== ''; t = t.slice(0, Math.max(t.lastIndexOf(' '), t.lastIndexOf('-'), 0)))
    if (ok(t)) return t;
  return null;
}

/** Blanks out card numbers, bank details and government ids. */
export function hideNumbers(text: string): string {
  const swap = (ok: (t: string) => boolean, word: string) => (m: string) => {
    const hit = longest(m, ok);
    return hit === null ? m : `${word}${m.slice(hit.length)}`;
  };
  return text
    .replace(
      CARD,
      swap((t) => !/\d{4}-\d{2}-\d{2}/.test(t) && isCardNumber(t), '[card number hidden]'),
    )
    .replace(IBAN, swap(isIban, '[bank details hidden]'))
    .replace(CARD_CODE, '$1$2[card code hidden]')
    .replace(SORT_CODE, '[bank details hidden]')
    .replace(IDS, '[ID number hidden]')
    .replace(LABELLED, (m, label: string, gap: string, value: string) =>
      value.replace(/\D/g, '').length < 6 || DATE.test(value)
        ? m
        : `${label}${gap}${BANK.test(label) ? '[bank details hidden]' : '[ID number hidden]'}`,
    );
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The bank accounts written in a text: IBANs, sort code with number, and labelled numbers. */
export function accountsIn(text: string): string[] {
  const ibans = [...text.matchAll(IBAN)].flatMap((m) => longest(m[0], isIban) ?? []);
  const uk = [...text.matchAll(SORT_CODE)].map((m) => m[0]);
  const labelled = [...text.matchAll(LABELLED)]
    .filter((m) => BANK.test(m[1] ?? '') && !/^(sort|iban|routing)/i.test(m[1] ?? ''))
    .map((m) => m[3] ?? '')
    .filter((v) => v.replace(/\D/g, '').length >= 6 && !DATE.test(v) && !isIban(v));
  return [...new Set([...ibans, ...uk, ...labelled])];
}

/** A text as an AI may read it: private numbers and private fields blanked out. */
export function hidePrivate(ctx: Ctx, text: string): string {
  let out = hideNumbers(text);
  const on = marked(ctx);
  if (on.size === 0) return out;
  // What a record holds as text is written with \n and \" inside the data the AI reads.
  const plain = `${text}\n${text.replace(/\\n/g, '\n').replace(/\\(["\\/])/g, '$1')}`;
  for (const s of sources(ctx)) {
    if (!on.has(s.id)) continue;
    const hidden = `[${s.name} hidden]`;
    out = out.replace(
      new RegExp(`"${s.key}":\\s*(?:"(?:[^"\\\\]|\\\\.)*"|-?\\d[\\d.]*|true|false)`, 'g'),
      () => `"${s.key}":${JSON.stringify(hidden)}`,
    );
    if (s.type === 'boolean') continue;
    // Shorter values ("42", "Gold") are everyday words and numbers: only the field itself hides.
    const found = ctx.db.prepare(s.sql).all(...s.params, s.type === 'number' ? 5 : 4, plain) as {
      v: string;
    }[];
    for (const { v } of found) {
      const asJson = JSON.stringify(v).slice(1, -1);
      for (const form of new Set([v, asJson])) {
        out = out.replace(
          new RegExp(`(?<![\\p{L}\\p{N}])${escaped(form)}(?![\\p{L}\\p{N}])`, 'giu'),
          () => hidden,
        );
      }
    }
  }
  return out;
}

/** The {{tags}} an AI step fills in, with the contact's private fields blanked out. */
export function hideInTags(ctx: Ctx, tags: Record<string, string>): Record<string, string> {
  const out = { ...tags };
  for (const f of aiPrivacyFields(ctx)) {
    if (!f.private || !f.id.startsWith('contact:')) continue;
    const key = f.id.slice('contact:'.length);
    const tag = key === '@phone' ? 'phone' : `custom.${key}`;
    if ((out[tag] ?? '') !== '') out[tag] = `[${f.label.slice('Contact: '.length)} hidden]`;
  }
  return out;
}

/** The same model, given every text with private details blanked out. */
export function privately(ctx: Ctx, model: ChatModel): ChatModel {
  return {
    name: model.name,
    chat: async (messages, options) => {
      assertNotAboutSealed(ctx, messages.map((m) => m.content).join('\n'));
      return model.chat(
        messages.map((m) => ({ ...m, content: hidePrivate(ctx, m.content) })),
        options,
      );
    },
  };
}

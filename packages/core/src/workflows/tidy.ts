import { z } from 'zod';
import { getContact, updateContact } from '../crm/contacts.js';
import { listCustomFields } from '../crm/customFields.js';
import { fillFields } from '../channels/templates.js';
import { SamError } from '../errors.js';
import type { ActionRegistry } from './actions.js';
import { stepValues } from './values.js';

/**
 * The "Tidy up data" step (like n8n's Edit Fields): write a contact field from some text
 * with {{tags}}, changed one way on the way in.
 */
export const TIDY_CHANGES = [
  'keep as is',
  'trim spaces',
  'UPPER CASE',
  'lower case',
  'Capitalise Each Word',
  'add',
  'subtract',
  'multiply by',
  'divide by',
  'add days to a date',
  'use this if empty',
] as const;
export type TidyChange = (typeof TIDY_CHANGES)[number];

const TIDY_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'source'] as const;

function toNumber(text: string, what: string): number {
  const n = Number(text.trim().replaceAll(',', ''));
  if (text.trim() === '' || !Number.isFinite(n)) {
    throw new SamError('VALIDATION', `${what} "${text}" is not a number`);
  }
  return n;
}

/** Cuts floating-point noise (0.1 + 0.2), or rounds to `decimals` places when given. */
function roundTo(n: number, decimals: number | undefined): string {
  const fixed = decimals === undefined ? Number(n.toPrecision(12)) : Number(n.toFixed(decimals));
  return String(Object.is(fixed, -0) ? 0 : fixed);
}

/** Changes one value. Pure: the same input always gives the same output. */
export function tidyValue(text: string, change: TidyChange, by = '', decimals?: number): string {
  switch (change) {
    case 'keep as is':
      return text;
    case 'trim spaces':
      return text.trim().replace(/\s+/g, ' ');
    case 'UPPER CASE':
      return text.toUpperCase();
    case 'lower case':
      return text.toLowerCase();
    case 'Capitalise Each Word':
      return text
        .toLowerCase()
        .replace(/(^|[\s\-'’])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
    case 'add':
    case 'subtract':
    case 'multiply by':
    case 'divide by': {
      const a = toNumber(text, 'The value');
      const b = toNumber(by, 'The number to use');
      if (change === 'divide by' && b === 0) {
        throw new SamError('VALIDATION', 'Cannot divide by 0');
      }
      const result =
        change === 'add'
          ? a + b
          : change === 'subtract'
            ? a - b
            : change === 'multiply by'
              ? a * b
              : a / b;
      return roundTo(result, decimals);
    }
    case 'add days to a date': {
      const day = /^(\d{4}-\d{2}-\d{2})/.exec(text.trim())?.[1];
      const d = new Date(`${day ?? 'x'}T00:00:00.000Z`);
      if (day === undefined || Number.isNaN(d.getTime()) || !d.toISOString().startsWith(day)) {
        throw new SamError('VALIDATION', `"${text}" is not a date like 2025-01-31`);
      }
      const days = toNumber(by, 'The number of days');
      if (!Number.isInteger(days)) {
        throw new SamError('VALIDATION', 'The number of days must be a whole number');
      }
      return new Date(d.getTime() + days * 86_400_000).toISOString().slice(0, 10);
    }
    case 'use this if empty':
      return text.trim() === '' ? by : text;
  }
}

export function registerTidyStep(registry: ActionRegistry): ActionRegistry {
  return registry.register({
    name: 'tidy_data',
    label: 'Tidy up data',
    description:
      'Write a contact field, e.g. "firstName" or "custom.plan", from some text with {{tags}} (empty: the field as it is now), changed one way: trim spaces, upper or lower case, capitalise words, add / subtract / multiply / divide by a number, add days to a date, or use a default when empty. Put the number or default in "by".',
    params: z
      .object({
        field: z
          .string()
          .trim()
          .regex(new RegExp(`^(${TIDY_FIELDS.join('|')}|custom\\.[a-zA-Z0-9_]+)$`), {
            error: `use one of ${TIDY_FIELDS.join(', ')} or custom.<field>`,
          }),
        value: z.string().max(5000).optional(),
        change: z.enum(TIDY_CHANGES).optional(),
        by: z.string().max(1000).optional(),
        decimals: z.number().int().min(0).max(6).optional(),
      })
      .strict(),
    run: (ac, params) => {
      const values = stepValues(ac);
      const contact = getContact(ac.ctx, ac.contactId);
      const now = params.field.startsWith('custom.')
        ? contact.custom[params.field.slice(7)]
        : contact[params.field as (typeof TIDY_FIELDS)[number]];
      const text =
        params.value === undefined ? String(now ?? '') : fillFields(params.value, values);
      const result = tidyValue(
        text,
        params.change ?? 'keep as is',
        fillFields(params.by ?? '', values),
        params.decimals,
      );
      if (params.field.startsWith('custom.')) {
        const key = params.field.slice(7);
        const type = listCustomFields(ac.ctx, 'contact').find((f) => f.key === key)?.type;
        const value =
          result === ''
            ? null
            : type === 'number'
              ? toNumber(result, 'The result')
              : type === 'boolean'
                ? /^(true|yes|1)$/i.test(result.trim())
                : result;
        updateContact(ac.ctx, ac.contactId, { custom: { [key]: value } });
      } else {
        updateContact(ac.ctx, ac.contactId, { [params.field]: result });
      }
      return { field: params.field, value: result };
    },
  });
}

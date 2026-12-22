import type { Ctx } from './context.js';
import { defineCustomField, listCustomFields, type CustomFieldInput } from './customFields.js';

/**
 * Birthday, age range and gender: details SAM never works out from a name, a photo or what
 * someone buys, as such guesses are often wrong and can hurt. They are ordinary contact
 * fields, optional everywhere, filled in only by the person or by someone they told; lists
 * can use them like any other field.
 */
const DETAILS: (CustomFieldInput & { type: 'date' | 'select' | 'text' })[] = [
  { objectType: 'contact', key: 'birthday', label: 'Birthday', type: 'date' },
  {
    objectType: 'contact',
    key: 'age_range',
    label: 'Age range',
    type: 'select',
    options: ['Under 18', '18 to 24', '25 to 34', '35 to 44', '45 to 54', '55 to 64', '65 or over'],
  },
  { objectType: 'contact', key: 'gender', label: 'Gender (in their own words)', type: 'text' },
];

export interface PersonalDetail {
  key: string;
  label: string;
  added: boolean;
}

/** The details, and whether the business already has a contact field for each. */
export function personalDetails(ctx: Ctx): PersonalDetail[] {
  const have = new Map(listCustomFields(ctx, 'contact').map((f) => [f.key, f.label]));
  return DETAILS.map(({ key, label }) => ({
    key,
    label: have.get(key) ?? label,
    added: have.has(key),
  }));
}

/** Adds the contact field for one of them, unless there already is one. */
export function addPersonalDetail(ctx: Ctx, key: string): PersonalDetail[] {
  const wanted = DETAILS.find((d) => d.key === key);
  if (wanted !== undefined && !listCustomFields(ctx, 'contact').some((f) => f.key === key)) {
    defineCustomField(ctx, wanted);
  }
  return personalDetails(ctx);
}

/** Whether a contact field is one of these, so the AI may not fill it in by itself. */
export const isPersonalDetail = (key: string): boolean => DETAILS.some((d) => d.key === key);

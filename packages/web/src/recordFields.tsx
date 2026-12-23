import type { ReactNode } from 'react';
import { type Page } from './api.js';
import { opt, show, type FieldSpec, type FormValues } from './kit.js';
import { useTeam } from './owners.js';
import { Field, useLoad } from './ui.js';

/** The fields people made themselves, and the details records need: shared by record forms. */
export interface CustomField {
  id: string;
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'date' | 'select';
  options: string[];
  required: boolean;
  /** Set on a calculated field, which nobody types into. */
  formula: string | null;
}

export const ADDRESS_FIELDS: FieldSpec[] = [
  { key: 'country', label: 'Country' },
  { key: 'region', label: 'Region or state' },
  { key: 'postcode', label: 'Postcode' },
];

export const CONTACT_FIELDS: FieldSpec[] = [
  { key: 'firstName', label: 'First name' },
  { key: 'lastName', label: 'Last name' },
  { key: 'email', label: 'Email', type: 'email' },
  { key: 'phone', label: 'Phone' },
  { key: 'source', label: 'Source' },
  ...ADDRESS_FIELDS,
];

export const COMPANY_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Company name', required: true },
  { key: 'domain', label: 'Website domain', placeholder: 'bloom.example' },
  { key: 'industry', label: 'Industry' },
  { key: 'employees', label: 'Number of people', type: 'number' },
  ...ADDRESS_FIELDS,
];

/** What an entry rule can ask for, besides people's own fields (as in core's entryRules). */
export const ENTRY_FIELDS = {
  contact: [
    ...CONTACT_FIELDS,
    { key: 'companyId', label: 'Company' },
    { key: 'ownerId', label: 'Owner' },
  ],
  company: [...COMPANY_FIELDS.filter((f) => f.key !== 'name'), { key: 'ownerId', label: 'Owner' }],
};

/** Form fields for the custom fields people type into; calculated ones are left out. */
export function customSpecs(fields: CustomField[]): FieldSpec[] {
  return fields
    .filter((f) => f.formula === null)
    .map((f) => ({
      key: `custom.${f.key}`,
      label: f.label,
      required: f.required,
      type: f.type === 'boolean' ? 'checkbox' : f.type,
      ...(f.type === 'select' ? { options: opt(f.options) } : {}),
    }));
}

export function customInitial(
  fields: CustomField[],
  custom: Record<string, unknown> = {},
): FormValues {
  const out: FormValues = {};
  for (const f of fields) {
    const v = custom[f.key];
    if (f.formula !== null || v === undefined || v === null) continue;
    out[`custom.${f.key}`] = typeof v === 'boolean' ? v : show(v);
  }
  return out;
}

/** A form's values as a change to a record: what was left empty is cleared. */
export function recordPatch(
  specs: FieldSpec[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const s of specs) {
    const v = values[s.key] ?? (s.type === 'checkbox' ? false : null);
    if (s.key.startsWith('custom.')) custom[s.key.slice(7)] = v;
    else patch[s.key] = v;
  }
  return Object.keys(custom).length === 0 ? patch : { ...patch, custom };
}

/** The calculated fields, read-only, for the foot of a form. */
export function Calculated({
  fields,
  custom,
}: {
  fields: CustomField[];
  custom: Record<string, unknown> | undefined;
}): ReactNode {
  return fields
    .filter((f) => f.formula !== null)
    .map((f) => (
      <Field key={f.key} label={`${f.label} (worked out when you save)`}>
        <input readOnly value={show(custom?.[f.key])} />
      </Field>
    ));
}

/** The details a new contact with this status must have, that the short form does not ask for. */
export function useNeededFields(stage: string, asked: readonly string[]): FieldSpec[] {
  const rules = useLoad<{ contact: Record<string, string[]> }>('entryRules');
  const custom = useLoad<CustomField[]>('customFields', { objectType: 'contact' });
  const needed = (rules.data?.contact[stage] ?? []).filter((k) => !asked.includes(k));
  const companies = useLoad<Page<{ id: string; name: string }>>(
    needed.includes('companyId') ? 'companies' : null,
    { limit: 200 },
  );
  const team = useTeam();
  const named = (items: { id: string; name: string }[]) =>
    items.map((x) => ({ value: x.id, label: x.name }));
  const all: FieldSpec[] = [
    ...CONTACT_FIELDS,
    {
      key: 'companyId',
      label: 'Company',
      type: 'select',
      options: named(companies.data?.items ?? []),
    },
    { key: 'ownerId', label: 'Owner', type: 'select', options: named(team.members) },
    ...customSpecs(custom.data ?? []),
  ];
  return all.filter((f) => needed.includes(f.key)).map((f) => ({ ...f, required: true }));
}

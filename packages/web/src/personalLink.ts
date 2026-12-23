/** An address for each person's own link: `{{custom.page | https://…}}`, apart and back. */
export interface PersonalAddress {
  field: string;
  /** Where people without one go; '' leaves the button out for them. */
  other: string;
}

export function readPersonal(url: string): PersonalAddress | null {
  const m = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*(?:\|\s*([^}]*?)\s*)?\}\}$/.exec(url.trim());
  return m === null ? null : { field: m[1] ?? '', other: m[2] ?? '' };
}

export const writePersonal = ({ field, other }: PersonalAddress): string => {
  const clean = other.replace(/[{}|\s()]/g, '');
  return clean === '' ? `{{${field}}}` : `{{${field} | ${clean}}}`;
};

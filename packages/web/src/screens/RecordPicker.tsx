import { useState } from 'react';
import { personName, type Contact, type Page } from '../api.js';
import { useLoad } from '../ui.js';

export type RecordType = 'contact' | 'company' | 'deal';
export const RECORD_PATHS: Record<RecordType, string> = {
  contact: 'contacts',
  company: 'companies',
  deal: 'deals',
};

interface Named {
  id: string;
  name: string;
}

/** Search for one contact, company or deal and choose it. */
export function RecordPicker({
  type,
  value,
  onChange,
  label,
  without,
}: {
  type: RecordType;
  value: string;
  onChange: (id: string, name: string) => void;
  label: string;
  /** Left out of the choices: the record this is for. */
  without?: string;
}) {
  const [search, setSearch] = useState('');
  const list = useLoad<Page<Contact | Named>>(RECORD_PATHS[type], {
    limit: 50,
    ...(search.trim() === '' ? {} : { search: search.trim() }),
  });
  const items = (list.data?.items ?? [])
    .filter((r) => r.id !== without)
    .map((r) => ({
      id: r.id,
      name: 'name' in r ? r.name : personName(r),
      email: 'email' in r ? r.email : null,
    }));
  return (
    <span className="row">
      <input
        type="search"
        aria-label={`Search for ${label.toLowerCase()}`}
        placeholder="Search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
      />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value, items.find((r) => r.id === e.target.value)?.name ?? '');
        }}
      >
        <option value="">Choose…</option>
        {items.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
            {r.email === null ? '' : ` <${r.email}>`}
          </option>
        ))}
      </select>
    </span>
  );
}

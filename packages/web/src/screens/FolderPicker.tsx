import { useState } from 'react';
import { ErrorNote, Field, useLoad } from '../ui.js';

interface Place {
  label: string;
  folder: string;
}

/** Picks a drive or synced folder SAM found, or takes the address of another one. */
export function FolderPicker({
  label = 'Where the copies are',
  value,
  onChange,
}: {
  label?: string;
  value: string;
  onChange: (folder: string) => void;
}) {
  const places = useLoad<Place[]>('awayPlaces');
  const known = places.data ?? [];
  const [other, setOther] = useState(false);
  const typed = other || (value !== '' && !known.some((p) => p.folder === value));
  return (
    <>
      <Field label={label}>
        <select
          value={typed ? 'other' : value}
          onChange={(e) => {
            const own = e.target.value === 'other';
            setOther(own);
            onChange(own ? '' : e.target.value);
          }}
        >
          <option value="" disabled>
            Choose a drive or folder
          </option>
          {known.map((p) => (
            <option key={p.folder} value={p.folder}>
              {p.label}
            </option>
          ))}
          <option value="other">Another folder</option>
        </select>
      </Field>
      {typed ? (
        <Field label="Folder address">
          <input
            value={value}
            placeholder="/Volumes/My drive/Backups"
            onChange={(e) => {
              onChange(e.target.value);
            }}
          />
        </Field>
      ) : null}
      <ErrorNote error={places.error} />
    </>
  );
}

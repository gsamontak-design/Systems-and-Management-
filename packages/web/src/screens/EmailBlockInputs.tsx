import { useState } from 'react';
import { call } from '../api.js';
import { readPersonal, writePersonal } from '../personalLink.js';
import { ErrorNote, useAction, useLoad } from '../ui.js';

/** Parts of the email designer: personal links, saved blocks and suggested products. */

export interface SavedBlock {
  id: string;
  name: string;
  body: string;
  usedBy: { id: string; name: string }[];
}

/** Where a button leads: one address for everyone, or the one kept in a contact field. */
export function ButtonLink({
  label,
  url,
  onChange,
}: {
  label: string;
  url: string;
  onChange: (url: string) => void;
}) {
  const fields = useLoad<{ key: string; label: string; type: string }[]>('customFields', {
    objectType: 'contact',
  });
  const own = (fields.data ?? []).filter((f) => f.type === 'text');
  const personal = readPersonal(url);
  return (
    <>
      {personal === null ? (
        // Not type="url": an address may have a personal field in it.
        <input
          aria-label={label}
          inputMode="url"
          value={url}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      ) : null}
      {own.length === 0 && personal === null ? null : (
        <select
          aria-label={`${label} from a field`}
          value={personal?.field ?? ''}
          onChange={(e) => {
            const field = e.target.value;
            const other = personal?.other ?? (/^https:\/\/\S+\.\S+$/.test(url) ? url : '');
            if (field !== '') onChange(writePersonal({ field, other }));
            else onChange(other === '' ? 'https://' : other);
          }}
        >
          <option value="">Same link for everyone</option>
          {personal !== null && !own.some((f) => `custom.${f.key}` === personal.field) ? (
            <option value={personal.field}>Each person’s {personal.field}</option>
          ) : null}
          {own.map((f) => (
            <option key={f.key} value={`custom.${f.key}`}>
              Each person’s “{f.label}”
            </option>
          ))}
        </select>
      )}
      {personal === null ? null : (
        <>
          <input
            aria-label={`${label} for people without one`}
            inputMode="url"
            placeholder="https://… for people without one"
            value={personal.other}
            onChange={(e) => {
              onChange(writePersonal({ field: personal.field, other: e.target.value }));
            }}
          />
          <span className="small muted">
            {personal.other === ''
              ? 'People without an address in that field get the email without this button.'
              : 'People without an address in that field go to this one.'}{' '}
            Only addresses that start with https:// are used.
          </span>
        </>
      )}
    </>
  );
}

/** Which saved block goes here. */
export function SavedChoice({
  label,
  blocks,
  value,
  onChange,
}: {
  label: string;
  blocks: SavedBlock[] | null;
  value: string;
  onChange: (id: string) => void;
}) {
  if (blocks === null) return null;
  const chosen = blocks.find((b) => b.id === value);
  return blocks.length === 0 ? (
    <p className="small muted">
      No saved blocks yet. Pick a block in an email and save it for other emails first.
    </p>
  ) : (
    <>
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        <option value="">Choose a saved block…</option>
        {value !== '' && chosen === undefined ? (
          <option value={value}>A block that is gone</option>
        ) : null}
        {blocks.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <p className="small muted">
        Change it under Marketing &gt; Emails; every email that isn’t sent yet follows.
      </p>
    </>
  );
}

/** Keeps the picked block for other emails, and points this email at it. */
export function SaveForOthers({
  number,
  body,
  onSaved,
}: {
  number: number;
  body: string;
  onSaved: (id: string) => void;
}) {
  const [name, setName] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  if (name === null) {
    return (
      <button
        type="button"
        className="small"
        disabled={body === ''}
        onClick={() => {
          setName('');
        }}
      >
        Save block {number} for other emails
      </button>
    );
  }
  return (
    <div className="row">
      <input
        aria-label="Saved block name"
        placeholder="e.g. Footer"
        maxLength={100}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
        }}
      />
      <button
        type="button"
        className="small primary"
        disabled={busy || name.trim() === ''}
        onClick={() => {
          void run(async () => {
            const made = await call<SavedBlock>('createSavedBlock', { block: { name, body } });
            setName(null);
            onSaved(made.id);
          });
        }}
      >
        Save block
      </button>
      <ErrorNote error={error} />
    </div>
  );
}

/** How many products to suggest, and the button on each. */
export function SuggestedInput({
  label,
  count,
  button,
  url,
  onChange,
}: {
  label: string;
  count: number;
  button: string;
  url: string;
  onChange: (patch: { count?: number; label?: string; url?: string }) => void;
}) {
  return (
    <>
      <div className="row">
        <select
          aria-label={`${label} how many`}
          value={count}
          onChange={(e) => {
            onChange({ count: Number(e.target.value) });
          }}
        >
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <option key={n} value={n}>
              {n === 1 ? '1 product' : `${String(n)} products`}
            </option>
          ))}
        </select>
        <input
          aria-label={`${label} button label`}
          placeholder="Button (optional)"
          value={button}
          onChange={(e) => {
            onChange({ label: e.target.value });
          }}
        />
        <input
          aria-label={`${label} button link`}
          type="url"
          placeholder="https://…"
          value={url}
          onChange={(e) => {
            onChange({ url: e.target.value });
          }}
        />
      </div>
      <p className="small muted">
        Each person sees products they haven’t bought: first what customers who bought the same
        things also bought, then what most customers buy. Until at least two customers have bought
        something they haven’t, this part is left out. The preview shows the most popular ones.
      </p>
    </>
  );
}

import { useState } from 'react';
import { call } from '../api.js';
import { SpecForm, type FieldSpec } from '../kit.js';
import { Card, ErrorNote, useAction } from '../ui.js';
import { base64 } from './RecordCards.js';

type Scanned = Record<
  'firstName' | 'lastName' | 'email' | 'phone' | 'jobTitle' | 'company' | 'website' | 'address',
  string
> & { companyId: string | null };

const FIELDS: FieldSpec[] = [
  { key: 'firstName', label: 'First name' },
  { key: 'lastName', label: 'Last name' },
  { key: 'email', label: 'Email', type: 'email' },
  { key: 'phone', label: 'Phone' },
  { key: 'jobTitle', label: 'Job title' },
  { key: 'company', label: 'Company' },
  { key: 'website', label: 'Website' },
  { key: 'address', label: 'Address' },
];

/** A photo of a business card becomes a contact, once a person checked what was read. */
export function CardScan({
  can,
  onDone,
}: {
  can: (op: string) => boolean;
  onDone: (id: string | null) => void;
}) {
  const [card, setCard] = useState<Scanned | null>(null);
  const { busy, error, run } = useAction();
  const save = async (v: Partial<Record<keyof Scanned, string>>) => {
    let companyId = v.company === card?.company ? (card?.companyId ?? null) : null;
    if (companyId === null && v.company !== undefined && can('createCompany')) {
      const company = {
        name: v.company,
        ...(v.website === undefined ? {} : { domain: v.website }),
      };
      companyId = (await call<{ id: string }>('createCompany', { company })).id;
      // Trying again after a refused contact must not make the company twice.
      setCard((c) => (c === null ? c : { ...c, company: v.company ?? '', companyId }));
    }
    const { firstName, lastName, email, phone } = v;
    const contact = Object.fromEntries(
      Object.entries({ firstName, lastName, email, phone, companyId }).filter(([, x]) => x != null),
    );
    const { id } = await call<{ id: string }>('createContact', { contact });
    const rest = [
      ['Job title', v.jobTitle],
      ['Company', companyId === null ? v.company : undefined],
      ['Website', v.website],
      ['Address', v.address],
    ].flatMap(([label, x]) => (x === undefined ? [] : [`${label ?? ''}: ${x}`]));
    if (rest.length > 0 && can('addNote')) {
      await call('addNote', {
        note: { contactId: id, body: `From their business card\n${rest.join('\n')}` },
      });
    }
    onDone(id);
  };
  return (
    <Card title="Scan a card">
      {card === null ? (
        <>
          <p className="muted">
            Take a photo of a business card. This computer reads it; the photo is not sent anywhere
            and not kept.
          </p>
          <label className="row">
            <span>Photo of the card</span>
            <input
              type="file"
              accept="image/*,.pdf"
              disabled={busy}
              onChange={(e) => {
                const input = e.currentTarget;
                const file = input.files?.[0];
                if (file === undefined) return;
                void run(async () => {
                  setCard(await call('readCard', { name: file.name, data: await base64(file) }));
                }).then(() => {
                  input.value = '';
                });
              }}
            />
          </label>
          {busy ? <p className="muted">Reading the card…</p> : null}
          <ErrorNote error={error} />
          <div className="row">
            <button
              type="button"
              onClick={() => {
                onDone(null);
              }}
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <p>Check what SAM read, and correct it. Nothing is saved yet.</p>
          <SpecForm
            specs={FIELDS}
            initial={{ ...card, companyId: '' }}
            submit="Add contact"
            onCancel={() => {
              onDone(null);
            }}
            onSubmit={save}
          />
        </>
      )}
    </Card>
  );
}

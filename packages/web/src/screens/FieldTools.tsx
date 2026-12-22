import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Card, ErrorNote, Loading, useLoad } from '../ui.js';
import type { CustomField } from '../recordFields.js';

interface FieldUses {
  uses: { kind: string; name: string }[];
  records: number;
}

/** Changing or deleting one of the team's own fields, showing first where it is used. */
export function FieldEditor({ field, done }: { field: CustomField; done: () => void }) {
  const used = useLoad<FieldUses>('customFieldUses', { id: field.id });
  const [asking, setAsking] = useState(false);
  if (used.error !== null) return <ErrorNote error={used.error} />;
  if (used.data === null) return <Loading what="where this field is used" />;
  const { uses, records } = used.data;
  const filled =
    records === 0
      ? 'No record has it filled in.'
      : `${String(records)} ${records === 1 ? 'record has' : 'records have'} it filled in.`;
  return (
    <Card
      title={`Change “${field.label}”`}
      actions={
        <button type="button" className="link" onClick={done}>
          Close
        </button>
      }
    >
      <h3>Where is this used?</h3>
      {uses.length === 0 ? (
        <p>Not used in any list, automation, form, report, email or view. {filled}</p>
      ) : (
        <>
          <ul aria-label="Where it is used">
            {uses.map((u) => (
              <li key={`${u.kind} ${u.name}`}>
                {u.kind}: <strong>{u.name}</strong>
              </li>
            ))}
          </ul>
          <p>{filled}</p>
        </>
      )}
      <SpecForm
        specs={[
          { key: 'label', label: 'Field name', required: true },
          ...(field.type === 'select'
            ? [{ key: 'options', label: 'Choices, comma separated', wide: true, required: true }]
            : []),
          ...(field.formula === null
            ? [{ key: 'required', label: 'Required', type: 'checkbox' as const }]
            : []),
        ]}
        initial={{
          label: field.label,
          options: field.options.join(', '),
          required: field.required,
        }}
        submit="Save field"
        onSubmit={async (v) => {
          await call('updateCustomField', {
            id: field.id,
            patch: {
              label: v.label,
              ...(typeof v.options === 'string'
                ? {
                    options: v.options
                      .split(',')
                      .map((o) => o.trim())
                      .filter((o) => o !== ''),
                  }
                : {}),
              ...(field.formula === null ? { required: v.required === true } : {}),
            },
          });
          done();
        }}
      />
      <p className="muted small">
        A new name shows everywhere at once. Everything that uses the field keeps working.
      </p>
      <h3>Delete it</h3>
      {uses.length > 0 ? (
        <p>Take it out of the places above first. Then you can delete it here.</p>
      ) : asking ? (
        <div className="row">
          <span>
            {records === 0
              ? 'Delete this field?'
              : `Delete this field and what ${records === 1 ? '1 record has' : `${String(records)} records have`} in it? This can't be undone.`}
          </span>
          <ActionButton
            primary
            label="Yes, delete it"
            run={() => call('deleteCustomField', { id: field.id })}
            done={done}
          />
          <button
            type="button"
            onClick={() => {
              setAsking(false);
            }}
          >
            Keep it
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="danger"
          onClick={() => {
            setAsking(true);
          }}
        >
          Delete field
        </button>
      )}
    </Card>
  );
}

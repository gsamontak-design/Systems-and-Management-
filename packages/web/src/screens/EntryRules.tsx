import { useState } from 'react';
import { call } from '../api.js';
import { ENTRY_FIELDS, type CustomField } from '../recordFields.js';
import { STAGES, stageText } from '../stages.js';
import { Card, ErrorNote, useAction, useLoad } from '../ui.js';

interface Rules {
  contact: Record<string, string[]>;
  company: string[];
}

/** What must be filled in before a contact with a given status, or any company, is saved. */
export function EntryRulesCard({ type }: { type: 'contact' | 'company' }) {
  const rules = useLoad<Rules>('entryRules');
  const custom = useLoad<CustomField[]>('customFields', { objectType: type });
  const [draft, setDraft] = useState<Rules | null>(null);
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  const now = draft ?? rules.data;
  if (now === null) return <ErrorNote error={rules.error} />;
  const fields = [
    ...ENTRY_FIELDS[type],
    ...(custom.data ?? []).map((f) => ({ key: `custom.${f.key}`, label: f.label })),
  ];
  const rows =
    type === 'company'
      ? [{ key: 'company', label: 'Every company', needs: now.company }]
      : STAGES.map((s) => ({ key: s, label: stageText(s), needs: now.contact[s] ?? [] }));
  const toggle = (row: string, needs: string[], field: string, on: boolean) => {
    const next = on ? [...needs, field] : needs.filter((f) => f !== field);
    setSaved(false);
    setDraft(
      type === 'company'
        ? { ...now, company: next }
        : { ...now, contact: { ...now.contact, [row]: next } },
    );
  };
  return (
    <Card title="What must be filled in">
      <p className="muted">
        {type === 'contact'
          ? 'A contact can’t be saved with a status until these are filled in. People who reach you by themselves, through a form, a booking or an email, are always let in, and you get a task to fill in what is missing.'
          : 'A company can’t be saved until these are filled in.'}{' '}
        Records you already have can still be changed. For deals, open Settings and choose what each
        stage needs.
      </p>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{type === 'contact' ? 'Status' : ''}</th>
              {fields.map((f) => (
                <th key={f.key}>{f.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                {fields.map((f) => (
                  <td key={f.key}>
                    <input
                      type="checkbox"
                      aria-label={`${r.label} needs ${f.label}`}
                      checked={r.needs.includes(f.key)}
                      onChange={(e) => {
                        toggle(r.key, r.needs, f.key, e.target.checked);
                      }}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ErrorNote error={error} />
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={busy || draft === null}
          onClick={() => {
            void run(() => call('saveEntryRules', { rules: draft })).then((ok) => {
              if (!ok) return;
              setDraft(null);
              setSaved(true);
              rules.reload();
            });
          }}
        >
          Save what is needed
        </button>
        {saved ? <span role="status">Saved.</span> : null}
      </div>
    </Card>
  );
}

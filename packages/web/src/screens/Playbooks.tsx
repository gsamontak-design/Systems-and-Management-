import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { ContactTabs } from './ContactTools.js';

type Can = (op: string) => boolean;

/** Call scripts (like HubSpot playbooks): questions to ask, whose answers go on the contact. */
export interface Question {
  key: string;
  label: string;
  type: 'text' | 'long' | 'choice' | 'number' | 'yesno';
  options?: string[];
  required?: boolean;
  saveTo?: string;
}

export interface Playbook {
  id: string;
  name: string;
  description: string | null;
  questions: Question[];
}

const TYPES: { value: Question['type']; label: string }[] = [
  { value: 'text', label: 'Short answer' },
  { value: 'long', label: 'Long answer' },
  { value: 'choice', label: 'Pick one' },
  { value: 'number', label: 'Number' },
  { value: 'yesno', label: 'Yes or no' },
];

interface Draft {
  label: string;
  type: Question['type'];
  options: string;
  required: boolean;
  saveTo: string;
}

const blank = (): Draft => ({ label: '', type: 'text', options: '', required: false, saveTo: '' });

/** A question's key, from its words: "Wedding date?" → "wedding_date". */
function keyFor(label: string, used: Set<string>): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^[^a-z]+|_+$/g, '')
      .slice(0, 30) || 'q';
  let key = base;
  for (let n = 2; used.has(key); n += 1) key = `${base}_${String(n)}`;
  used.add(key);
  return key;
}

function toQuestions(drafts: Draft[]): Question[] {
  const used = new Set<string>();
  return drafts
    .filter((d) => d.label.trim() !== '')
    .map((d) => ({
      key: keyFor(d.label, used),
      label: d.label.trim(),
      type: d.type,
      ...(d.type === 'choice'
        ? {
            options: d.options
              .split(',')
              .map((o) => o.trim())
              .filter((o) => o !== ''),
          }
        : {}),
      ...(d.required ? { required: true } : {}),
      ...(d.saveTo === '' ? {} : { saveTo: d.saveTo }),
    }));
}

function PlaybookEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial?: Playbook;
  onSave: (playbook: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const fields = useLoad<{ key: string; label: string; formula: string | null }[]>('customFields', {
    objectType: 'contact',
  });
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [drafts, setDrafts] = useState<Draft[]>(
    initial === undefined
      ? [blank()]
      : initial.questions.map((q) => ({
          label: q.label,
          type: q.type,
          options: (q.options ?? []).join(', '),
          required: q.required === true,
          saveTo: q.saveTo ?? '',
        })),
  );
  const action = useAction();
  const set = (i: number, patch: Partial<Draft>) => {
    setDrafts(drafts.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  };
  const targets = [
    { value: '', label: 'Only in the note' },
    { value: 'firstName', label: 'First name' },
    { value: 'lastName', label: 'Last name' },
    { value: 'phone', label: 'Phone' },
    ...(fields.data ?? [])
      .filter((f) => f.formula === null)
      .map((f) => ({ value: `custom.${f.key}`, label: f.label })),
  ];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(() =>
          onSave({
            name: name.trim(),
            description: description.trim() === '' ? null : description.trim(),
            questions: toQuestions(drafts),
          }),
        );
      }}
    >
      <Field label="Script name">
        <input
          value={name}
          required
          maxLength={120}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="When to use it (optional)">
        <input
          value={description}
          maxLength={2000}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
        />
      </Field>
      {drafts.map((d, i) => {
        const n = String(i + 1);
        return (
          <fieldset key={n} className="row">
            <legend>Question {n}</legend>
            <input
              aria-label={`Question ${n}`}
              value={d.label}
              placeholder="e.g. When is the wedding?"
              maxLength={300}
              onChange={(e) => {
                set(i, { label: e.target.value });
              }}
            />
            <select
              aria-label={`Answer type ${n}`}
              value={d.type}
              onChange={(e) => {
                set(i, { type: e.target.value as Question['type'] });
              }}
            >
              {TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            {d.type === 'choice' ? (
              <input
                aria-label={`Choices ${n} (with commas)`}
                value={d.options}
                placeholder="Classic, Wild"
                onChange={(e) => {
                  set(i, { options: e.target.value });
                }}
              />
            ) : null}
            <select
              aria-label={`Save answer ${n} to`}
              value={d.saveTo}
              onChange={(e) => {
                set(i, { saveTo: e.target.value });
              }}
            >
              {targets.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <label className="check">
              <input
                type="checkbox"
                checked={d.required}
                onChange={(e) => {
                  set(i, { required: e.target.checked });
                }}
              />
              Must answer
            </label>
            <button
              type="button"
              aria-label={`Remove question ${n}`}
              disabled={drafts.length === 1}
              onClick={() => {
                setDrafts(drafts.filter((_, j) => j !== i));
              }}
            >
              Remove
            </button>
          </fieldset>
        );
      })}
      <div className="row">
        <button
          type="button"
          onClick={() => {
            setDrafts([...drafts, blank()]);
          }}
        >
          Add question
        </button>
        <button type="submit" className="primary" disabled={action.busy}>
          Save script
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <ErrorNote error={action.error} />
    </form>
  );
}

export function Playbooks({ can }: { can: Can }) {
  const list = useLoad<Playbook[]>('playbooks');
  const [editing, setEditing] = useState<Playbook | 'new' | null>(null);
  return (
    <>
      <Header title="Call scripts">
        {can('createPlaybook') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New script
          </button>
        ) : null}
      </Header>
      <ContactTabs current="scripts" can={can} />
      <p className="muted">
        The questions to ask on a call. Open a contact and pick a script; the answers go on their
        timeline as a note, and can fill in their details.
      </p>
      {editing === null ? null : (
        <Card title={editing === 'new' ? 'New call script' : `Edit ${editing.name}`}>
          <PlaybookEditor
            key={editing === 'new' ? 'new' : editing.id}
            {...(editing === 'new' ? {} : { initial: editing })}
            onCancel={() => {
              setEditing(null);
            }}
            onSave={async (playbook) => {
              await (editing === 'new'
                ? call('createPlaybook', { playbook })
                : call('updatePlaybook', { id: editing.id, playbook }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="call scripts" />
      ) : list.data.length === 0 ? (
        <Empty>No call scripts yet.</Empty>
      ) : (
        list.data.map((p) => (
          <Card key={p.id} title={p.name}>
            {p.description === null ? null : <p className="muted">{p.description}</p>}
            <ol>
              {p.questions.map((q) => (
                <li key={q.key}>
                  {q.label}
                  {q.required === true ? ' *' : ''}
                </li>
              ))}
            </ol>
            <div className="row">
              {can('updatePlaybook') ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditing(p);
                  }}
                >
                  Edit {p.name}
                </button>
              ) : null}
              {can('deletePlaybook') ? (
                <ActionButton
                  label={`Delete ${p.name}`}
                  confirm={`Delete the call script "${p.name}"? Notes already saved stay.`}
                  run={() => call('deletePlaybook', { id: p.id })}
                  done={list.reload}
                />
              ) : null}
            </div>
          </Card>
        ))
      )}
    </>
  );
}

/** On a contact's page: pick a script, ask the questions, save the answers. */
export function ContactPlaybook({
  contactId,
  can,
  saved,
}: {
  contactId: string;
  can: Can;
  saved: () => void;
}) {
  const list = useLoad<Playbook[]>(can('runPlaybook') ? 'playbooks' : null);
  const [id, setId] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [followUp, setFollowUp] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const action = useAction();
  if (list.data === null || list.data.length === 0) return null;
  const book = list.data.find((p) => p.id === id);
  const set = (key: string, value: string) => {
    setAnswers({ ...answers, [key]: value });
  };
  return (
    <Card title="Call script">
      <Field label="Script to use">
        <select
          value={id}
          onChange={(e) => {
            setId(e.target.value);
            setAnswers({});
            setDone(null);
          }}
        >
          <option value="">Choose…</option>
          {list.data.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </Field>
      {book === undefined ? null : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const r = await call<{ task: { title: string } | null }>('runPlaybook', {
                id: book.id,
                contactId,
                run: {
                  answers: Object.fromEntries(
                    Object.entries(answers).filter(([, v]) => v.trim() !== ''),
                  ),
                  ...(followUp === '' ? {} : { followUpInDays: Number(followUp) }),
                },
              });
              setAnswers({});
              setFollowUp('');
              setDone(
                r.task === null
                  ? 'Saved as a note on the timeline.'
                  : `Saved as a note, and added the task "${r.task.title}".`,
              );
              saved();
            });
          }}
        >
          {book.description === null ? null : <p className="muted wide">{book.description}</p>}
          {book.questions.map((q) => {
            const label = `${q.label}${q.required === true ? ' *' : ''}`;
            const value = answers[q.key] ?? '';
            const change = (v: string) => {
              set(q.key, v);
            };
            return (
              <Field key={q.key} label={label}>
                {q.type === 'long' ? (
                  <textarea
                    value={value}
                    onChange={(e) => {
                      change(e.target.value);
                    }}
                  />
                ) : q.type === 'choice' || q.type === 'yesno' ? (
                  <select
                    value={value}
                    onChange={(e) => {
                      change(e.target.value);
                    }}
                  >
                    <option value="">—</option>
                    {(q.type === 'yesno' ? ['yes', 'no'] : (q.options ?? [])).map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type={q.type === 'number' ? 'number' : 'text'}
                    value={value}
                    onChange={(e) => {
                      change(e.target.value);
                    }}
                  />
                )}
              </Field>
            );
          })}
          <Field label="Follow up in (days, optional)">
            <input
              type="number"
              min="0"
              max="365"
              value={followUp}
              onChange={(e) => {
                setFollowUp(e.target.value);
              }}
            />
          </Field>
          <div className="wide">
            <button type="submit" className="primary" disabled={action.busy}>
              Save answers
            </button>
          </div>
        </form>
      )}
      {done === null ? null : <p role="status">{done}</p>}
      <ErrorNote error={action.error} />
    </Card>
  );
}

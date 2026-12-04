import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Card, Empty, ErrorNote, Header, Loading, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;

/** Snippets (like HubSpot snippets): text written once and dropped into answers and chats. */
interface Snippet {
  id: string;
  shortcut: string;
  body: string;
}

const FIELDS: FieldSpec[] = [
  { key: 'shortcut', label: 'Short name (e.g. opening-hours)', required: true },
  {
    key: 'body',
    label: 'Text ({{firstName}} works here)',
    type: 'textarea',
    required: true,
    wide: true,
  },
];

export function Snippets({ can }: { can: Can }) {
  const list = useLoad<Snippet[]>('snippets');
  const [editing, setEditing] = useState<Snippet | 'new' | null>(null);
  return (
    <>
      <Header title="Snippets">
        {can('createSnippet') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New snippet
          </button>
        ) : null}
      </Header>
      <SupportTabs current="snippets" can={can} />
      <p className="muted">
        Answers you give often. Pick one under a ticket or chat and it is added to your reply, with
        the person's name filled in.
      </p>
      {editing === null ? null : (
        <Card title={editing === 'new' ? 'New snippet' : `Edit ${editing.shortcut}`}>
          <SpecForm
            key={editing === 'new' ? 'new' : editing.id}
            specs={FIELDS}
            initial={editing === 'new' ? {} : { shortcut: editing.shortcut, body: editing.body }}
            submit="Save snippet"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={async (snippet) => {
              await (editing === 'new'
                ? call('createSnippet', { snippet })
                : call('updateSnippet', { id: editing.id, snippet }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="snippets" />
      ) : list.data.length === 0 ? (
        <Empty>No snippets yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Text</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((s) => (
              <tr key={s.id}>
                <td>{s.shortcut}</td>
                <td className="pre">{s.body}</td>
                <td>
                  <div className="row">
                    {can('updateSnippet') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setEditing(s);
                        }}
                      >
                        Edit {s.shortcut}
                      </button>
                    ) : null}
                    {can('deleteSnippet') ? (
                      <ActionButton
                        label={`Delete ${s.shortcut}`}
                        run={() => call('deleteSnippet', { id: s.id })}
                        done={list.reload}
                      />
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** A menu of snippets; the chosen one is filled in for the person and handed back. */
export function SnippetPicker({
  can,
  contactId,
  onPick,
}: {
  can: Can;
  contactId: string | null;
  onPick: (text: string) => void;
}) {
  const list = useLoad<Snippet[]>(can('fillSnippet') ? 'snippets' : null);
  const action = useAction();
  if (list.data === null || list.data.length === 0) return null;
  return (
    <>
      <select
        aria-label="Add a snippet"
        value=""
        disabled={action.busy}
        onChange={(e) => {
          const id = e.target.value;
          if (id === '') return;
          void action.run(async () => {
            const r = await call<{ text: string }>('fillSnippet', {
              id,
              ...(contactId === null ? {} : { contactId }),
            });
            onPick(r.text);
          });
        }}
      >
        <option value="">Add a snippet…</option>
        {list.data.map((s) => (
          <option key={s.id} value={s.id}>
            {s.shortcut}
          </option>
        ))}
      </select>
      <ErrorNote error={action.error} />
    </>
  );
}

import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { TextFileInput } from './AutomationData.js';

type Can = (op: string) => boolean;

interface KnowledgeFile {
  id: string;
  name: string;
  audience: 'team' | 'customers';
  sizeBytes: number;
  createdAt: string;
}

function AudienceOptions() {
  return (
    <>
      <option value="team">Internal: only for the team</option>
      <option value="customers">OK for customers</option>
    </>
  );
}

/** Files the local AI answers from, next to the help articles. */
export function KnowledgeFiles({ can }: { can: Can }) {
  const list = useLoad<KnowledgeFile[]>(can('knowledgeFiles') ? 'knowledgeFiles' : null);
  const [audience, setAudience] = useState('team');
  const action = useAction();
  const change = can('addKnowledgeFile');
  return (
    <Card title="Files the AI can answer from">
      <p className="muted">
        Price lists, policies and notes. Ask SAM answers from all of them and names the file. Drafts
        for customers only ever use files marked OK for customers. Text (.txt), Markdown (.md) and
        CSV files up to 500 KB; save a PDF as text first, SAM can&apos;t read those yet.
      </p>
      {change ? (
        <>
          <Field label="Who the new file is for">
            <select
              value={audience}
              onChange={(e) => {
                setAudience(e.target.value);
              }}
            >
              <AudienceOptions />
            </select>
          </Field>
          <TextFileInput
            label="Add a file"
            accept=".txt,.md,.markdown,.csv,text/plain,text/markdown,text/csv"
            onText={async (data, name) => {
              await call('addKnowledgeFile', { name, data, audience });
              list.reload();
            }}
          />
        </>
      ) : null}
      <ErrorNote error={list.error ?? action.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="files" />
        ) : null
      ) : list.data.length === 0 ? (
        <Empty>No files yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>File</th>
              <th>Who it is for</th>
              <th>Size</th>
              <th>Added</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((f) => (
              <tr key={f.id}>
                <td>{f.name}</td>
                <td>
                  <select
                    aria-label={`Who ${f.name} is for`}
                    disabled={!change || action.busy}
                    value={f.audience}
                    onChange={(e) => {
                      void action
                        .run(() =>
                          call('setKnowledgeFileAudience', { id: f.id, audience: e.target.value }),
                        )
                        .then(list.reload);
                    }}
                  >
                    <AudienceOptions />
                  </select>
                </td>
                <td>{Math.max(1, Math.round(f.sizeBytes / 1024))} KB</td>
                <td>{day(f.createdAt)}</td>
                <td>
                  {change ? (
                    <ActionButton
                      label={`Delete ${f.name}`}
                      confirm={`Delete “${f.name}”? The AI will no longer answer from it.`}
                      run={() => call('deleteKnowledgeFile', { id: f.id })}
                      done={list.reload}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

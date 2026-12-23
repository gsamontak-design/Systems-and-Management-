import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import { base64 } from './RecordCards.js';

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
        for customers only ever use files marked OK for customers. PDF, Word (.docx) and Excel
        (.xlsx) files up to 10 MB, and text, Markdown and CSV files up to 500 KB. SAM keeps the
        words, not the pictures, so a scanned page can&apos;t be read.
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
          <Field label="Add a file">
            <input
              type="file"
              accept=".pdf,.docx,.xlsx,.txt,.md,.markdown,.csv"
              disabled={action.busy}
              onChange={(e) => {
                const box = e.target;
                const file = box.files?.[0];
                if (file === undefined) return;
                const { name } = file;
                void action
                  .run(async () =>
                    /\.(pdf|docx|xlsx)$/i.test(name)
                      ? call('addKnowledgeDocument', { name, data: await base64(file), audience })
                      : call('addKnowledgeFile', { name, data: await file.text(), audience }),
                  )
                  .then(() => {
                    // So the same file can be chosen again after a mistake is put right.
                    box.value = '';
                    list.reload();
                  });
              }}
            />
          </Field>
          {action.busy ? <p className="muted">Reading…</p> : null}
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

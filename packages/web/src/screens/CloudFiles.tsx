import { useState } from 'react';
import { call, day } from '../api.js';
import { ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { NAMES, type Provider } from './OwnAccounts.js';

const DRIVES: Record<Provider, string> = { google: 'Google Drive', microsoft: 'OneDrive' };

interface CloudFile {
  id: string;
  name: string;
  url: string;
  changedAt: string | null;
  asPdf: boolean;
}

/** On a record's files: links to files in Google Drive or OneDrive, and finding one there. */
export function CloudFiles({
  recordType,
  recordId,
  can,
  copied,
}: {
  recordType: string;
  recordId: string;
  can: (op: string) => boolean;
  copied: () => void;
}) {
  const record = { recordType, recordId };
  const links = useLoad<
    { id: string; provider: Provider; name: string; url: string; canRemove: boolean }[]
  >('cloudLinks', record);
  const drives = useLoad<{ id: string; provider: Provider; email: string }[]>(
    can('searchCloudFiles') ? 'cloudDrives' : null,
  );
  const [chosen, setChosen] = useState('');
  const [words, setWords] = useState('');
  const [found, setFound] = useState<CloudFile[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const accountId = chosen === '' ? (drives.data?.[0]?.id ?? '') : chosen;
  const take = (op: 'linkCloudFile' | 'copyCloudFile', f: CloudFile) => {
    void run(() => call(op, { accountId, fileId: f.id, ...record })).then((ok) => {
      if (!ok) return;
      setNote(op === 'linkCloudFile' ? `Linked ${f.name}.` : `Saved a copy of ${f.name}.`);
      if (op === 'linkCloudFile') links.reload();
      else copied();
    });
  };
  return (
    <>
      {(links.data ?? []).length === 0 ? null : (
        <ul className="list" aria-label="Linked files">
          {links.data?.map((l) => (
            <li key={l.id}>
              <a href={l.url} target="_blank" rel="noreferrer">
                {l.name}
              </a>{' '}
              <span className="muted small">in {DRIVES[l.provider]}</span>{' '}
              {l.canRemove && can('removeCloudLink') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove the link to ${l.name}`}
                  onClick={() => {
                    void run(() => call('removeCloudLink', { id: l.id })).then(links.reload);
                  }}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {(drives.data ?? []).length === 0 ? null : (
        <details>
          <summary>Add from Google Drive or OneDrive</summary>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setNote(null);
              void run(async () => {
                setFound(await call('searchCloudFiles', { accountId, words }));
              });
            }}
          >
            {(drives.data ?? []).length < 2 ? null : (
              <Field label="Where to look">
                <select
                  value={accountId}
                  onChange={(e) => {
                    setChosen(e.target.value);
                    setFound(null);
                  }}
                >
                  {drives.data?.map((d) => (
                    <option key={d.id} value={d.id}>
                      {DRIVES[d.provider]} of {d.email}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label="Words in the file or its name">
              <input
                required
                minLength={2}
                value={words}
                onChange={(e) => {
                  setWords(e.target.value);
                }}
              />
            </Field>
            <button type="submit" disabled={busy}>
              Find files
            </button>
          </form>
          {found?.length === 0 ? <p className="muted">Nothing found.</p> : null}
          <ul className="list" aria-label="Files found">
            {(found ?? []).map((f) => (
              <li key={f.id}>
                {f.name}{' '}
                <span className="muted small">
                  {f.changedAt === null ? '' : day(f.changedAt)}
                  {f.asPdf ? ' · a copy is a PDF' : ''}
                </span>
                <div className="row">
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Link ${f.name}`}
                    onClick={() => {
                      take('linkCloudFile', f);
                    }}
                  >
                    Add a link
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Copy ${f.name}`}
                    onClick={() => {
                      take('copyCloudFile', f);
                    }}
                  >
                    Save a copy
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <p className="muted small">
            A link opens only for people who may open the file at {NAMES.google} or{' '}
            {NAMES.microsoft}. A copy stays in SAM and does not change with it.
          </p>
        </details>
      )}
      {note === null ? null : <p role="status">{note}</p>}
      <ErrorNote error={error ?? links.error} />
    </>
  );
}

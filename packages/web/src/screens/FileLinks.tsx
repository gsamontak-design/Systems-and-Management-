import { useState } from 'react';
import { call, day, when, type FileLink } from '../api.js';
import { ActionButton, CopyBox, SpecForm } from '../kit.js';
import { ErrorNote, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** Sharing one file by private link, and who opened it when. Shown under the file. */
export function FileLinks({ file, can }: { file: { id: string; name: string }; can: Can }) {
  const links = useLoad<FileLink[]>('fileLinks', { fileId: file.id });
  const [live, setLive] = useState<boolean | null>(null);
  const change = async (op: string, args: Record<string, unknown>) => {
    setLive((await call<{ live: boolean }>(op, args)).live);
    links.reload();
  };
  return (
    <div>
      {can('createFileLink') ? (
        <SpecForm
          specs={[{ key: 'days', label: 'Link works for (days)', type: 'number', required: true }]}
          initial={{ days: '30' }}
          submit="Make a private link"
          onSubmit={(v) => change('createFileLink', { fileId: file.id, ...v })}
        />
      ) : null}
      {live === false ? (
        <p className="muted" role="status">
          Saved, but not online yet. SAM will try again soon.
        </p>
      ) : null}
      <ErrorNote error={links.error} />
      <ul className="plain">
        {links.data?.map((l) => (
          <LinkRow key={l.id} link={l} can={can} change={change} />
        ))}
      </ul>
    </div>
  );
}

function LinkRow({
  link: l,
  can,
  change,
}: {
  link: FileLink;
  can: Can;
  change: (op: string, args: Record<string, unknown>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const opens = useLoad<string[]>(open ? 'fileLinkOpens' : null, { id: l.id });
  return (
    <li>
      {l.live && l.url !== null ? <CopyBox label="Private link" value={l.url} /> : null}
      <span className="muted">
        {l.live
          ? `Works until ${day(l.expiresAt)}`
          : l.turnedOffAt !== null
            ? `Turned off on ${day(l.turnedOffAt)}`
            : `Ended on ${day(l.expiresAt)}`}
        {' · '}
        {l.opens === 0
          ? 'Not opened yet'
          : `Opened ${l.opens === 1 ? 'once' : `${String(l.opens)} times`}, last ${when(l.lastOpenedAt)}`}
      </span>{' '}
      {l.opens > 1 && !open ? (
        <button
          type="button"
          className="link"
          onClick={() => {
            setOpen(true);
          }}
        >
          Show every time
        </button>
      ) : null}{' '}
      {l.live && can('turnOffFileLink') ? (
        <ActionButton label="Turn off" run={() => change('turnOffFileLink', { id: l.id })} />
      ) : null}
      {opens.data === null ? null : (
        <ul className="plain">
          {opens.data.map((at, i) => (
            <li key={i}>{when(at)}</li>
          ))}
        </ul>
      )}
    </li>
  );
}

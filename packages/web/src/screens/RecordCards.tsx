import { CloudFiles } from './CloudFiles.js';
import { restoreLink } from './Restore.js';
import { useState } from 'react';
import { ago, call, day, downloadFrom, when, type RecordChange, type Task } from '../api.js';
import { show } from '../kit.js';
import { Card, Empty, ErrorNote, useAction, useLoad } from '../ui.js';
import { AiBadge } from '../care.js';
import { callCost, talkTime } from './CallCard.js';
import { useTeam } from '../owners.js';
import { UndoOne } from './AiControl.js';
import { FileListen } from './FileListen.js';
import { FileLinks } from './FileLinks.js';
import { TaskMore } from './Work.js';

type Can = (op: string) => boolean;
/** The record the notes or tasks belong to. */
export type RecordLink = { contactId: string } | { dealId: string };

/** A record's own (custom) fields, calculated ones included, as rows of its details list. */
export function OwnFields({
  objectType,
  custom = {},
}: {
  objectType: 'contact' | 'company' | 'deal' | 'activity';
  custom?: Record<string, unknown> | undefined;
}) {
  const fields = useLoad<{ key: string; label: string }[]>('customFields', { objectType });
  return Object.entries(custom).map(([k, v]) => (
    <span key={k} className="contents">
      <dt>{fields.data?.find((f) => f.key === k)?.label ?? k.replaceAll('_', ' ')}</dt>
      <dd>{show(v)}</dd>
    </span>
  ));
}

/** Notes on a contact or a deal: add one (with @mentions), read them, delete one. */
export function NotesCard({
  link,
  notes,
  can,
  saved,
}: {
  link: RecordLink;
  notes: { id: string; body: string; createdAt: string }[];
  can: Can;
  saved: () => void;
}) {
  const [note, setNote] = useState('');
  const action = useAction();
  return (
    <Card title="Notes">
      {can('addNote') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() => call('addNote', { note: { ...link, body: note } }))
              .then((ok) => {
                if (ok) setNote('');
                saved();
              });
          }}
        >
          <input
            aria-label="New note"
            placeholder="Add a note (type @ and a name to tell a teammate, or @everyone)"
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
          <button type="submit" disabled={note.trim() === ''}>
            Add
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error} />
      {notes.length === 0 ? <Empty>No notes yet.</Empty> : null}
      <ul className="list">
        {notes.map((n) => (
          <li key={n.id}>
            <p className="pre">{n.body}</p>
            <span className="muted small">{when(n.createdAt)}</span>{' '}
            {can('deleteNote') ? (
              <button
                type="button"
                className="link"
                aria-label={`Delete note ${n.body.slice(0, 30)}`}
                onClick={() => {
                  void action.run(() => call('deleteNote', { id: n.id })).then(saved);
                }}
              >
                Delete
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Tasks on a contact or a deal: add one, tick it off, delete it. */
export function TasksCard({
  link,
  tasks,
  can,
  saved,
}: {
  link: RecordLink;
  tasks: Task[];
  can: Can;
  saved: () => void;
}) {
  const [task, setTask] = useState('');
  const team = useTeam();
  const action = useAction();
  return (
    <Card title="Tasks">
      {can('createTask') ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() => call('createTask', { task: { ...link, title: task } }))
              .then((ok) => {
                if (ok) setTask('');
                saved();
              });
          }}
        >
          <input
            aria-label="New task"
            placeholder="Add a task"
            value={task}
            onChange={(e) => {
              setTask(e.target.value);
            }}
          />
          <button type="submit" disabled={task.trim() === ''}>
            Add
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error} />
      <ul className="list">
        {tasks.map((t) => (
          <li key={t.id}>
            <label className="row">
              <input
                type="checkbox"
                checked={t.status === 'done'}
                disabled={!can('setTaskDone')}
                onChange={() => {
                  void action
                    .run(() => call('setTaskDone', { id: t.id, done: t.status !== 'done' }))
                    .then(saved);
                }}
              />
              <span className={t.status === 'done' ? 'struck' : ''}>{t.title}</span>
              <AiBadge by={t.madeByAi} />
            </label>
            <TaskMore task={t} team={team} can={can} saved={saved} />
            {can('deleteTask') ? (
              <button
                type="button"
                className="link"
                aria-label={`Delete task ${t.title}`}
                onClick={() => {
                  void action.run(() => call('deleteTask', { id: t.id })).then(saved);
                }}
              >
                Delete
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

export interface SamEvent {
  id: string;
  type: string;
  occurredAt: string;
  source: string;
  properties: Record<string, unknown>;
}

/** What happened to a contact or a deal, newest first. */
export function TimelineCard({ items, error }: { items: SamEvent[]; error: string | null }) {
  return (
    <Card title="Timeline">
      <ErrorNote error={error} />
      <ol className="timeline">
        {items.map((e) => (
          <li key={e.id}>
            <span className="muted small">{when(e.occurredAt)}</span>{' '}
            {e.type === 'company.signal' && typeof e.properties.says === 'string'
              ? `Their company: ${e.properties.says}`
              : e.type.replaceAll('.', ' ').replaceAll('_', ' ')}
            {e.type === 'call.logged' || e.type === 'meeting.logged' ? (
              <span className="muted">
                {' '}
                · {typeof e.properties.outcome === 'string' ? e.properties.outcome : ''}
                {typeof e.properties.by === 'string' ? ` by ${e.properties.by}` : ''}
                {typeof e.properties.seconds === 'number'
                  ? `, ${talkTime(e.properties.seconds)}`
                  : ''}
                {typeof e.properties.costMicros === 'number' &&
                typeof e.properties.currency === 'string'
                  ? `, ${callCost(e.properties.costMicros, e.properties.currency)}`
                  : ''}
                {typeof e.properties.notes === 'string' ? `: ${e.properties.notes}` : ''}
              </span>
            ) : null}
            {e.type === 'email.saved' ? (
              <span className="muted">
                {' '}
                · {e.properties.direction === 'out' ? 'we wrote' : 'they wrote'}{' '}
                {typeof e.properties.conversationId === 'string' ? (
                  <a href={`#/inbox/${e.properties.conversationId}`}>
                    {show(e.properties.subject)}
                  </a>
                ) : (
                  show(e.properties.subject)
                )}
                {typeof e.properties.text === 'string'
                  ? `: ${e.properties.text.slice(0, 200)}`
                  : ''}
              </span>
            ) : null}
            {typeof e.properties.callNoteId === 'string' ? (
              <>
                {' '}
                <a href={`#/call-notes/${e.properties.callNoteId}`}>What was said</a>
              </>
            ) : null}
            {e.type === 'deal.progress_noticed' ? (
              <span className="muted">
                {' '}
                · moved to {String(e.properties.stage)} because of: “{String(e.properties.reason)}”
              </span>
            ) : null}
            {typeof e.properties.custom === 'object' && e.properties.custom !== null ? (
              <dl className="details small">
                <OwnFields
                  objectType="activity"
                  custom={e.properties.custom as Record<string, unknown>}
                />
              </dl>
            ) : null}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/** core's RecordFile, with whether the signed-in person may delete it. */
interface RecordFile {
  id: string;
  name: string;
  sizeBytes: number;
  uploadedByName: string | null;
  createdAt: string;
  canDelete: boolean;
}

export function size(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A chosen file's bytes as base64 (what attachFile and addEmailPicture take). */
export function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve((reader.result as string).replace(/^data:[^,]*,/, ''));
    };
    reader.onerror = () => {
      reject(new Error('That file could not be read'));
    };
    reader.readAsDataURL(file);
  });
}

/** Saves a file attached to a record to the browser's downloads. */
function download(file: RecordFile): Promise<void> {
  return downloadFrom('downloadFile', { id: file.id }, file.name);
}

const isMedia = (name: string) => /\.(m4a|mp3|wav|aac|aiff?|caf|flac|mp4|m4v|mov)$/i.test(name);

/** Files on a contact, company, deal or ticket: add one, listen, download, delete. */
export function FilesCard({
  recordType,
  recordId,
  can,
}: {
  recordType: 'contact' | 'company' | 'deal' | 'ticket';
  recordId: string;
  can: Can;
}) {
  const files = useLoad<RecordFile[]>('files', { recordType, recordId });
  const [sharing, setSharing] = useState<string | null>(null);
  const [listening, setListening] = useState<string | null>(null);
  const portal = recordType === 'contact' || recordType === 'ticket';
  const shares = useLoad<string[]>(
    portal && can('portalShares') && (files.data ?? []).length > 0 ? 'portalShares' : null,
    { fileIds: (files.data ?? []).map((f) => f.id) },
  );
  /** What was ticked on this screen, which wins over what was loaded. */
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [online, setOnline] = useState<{ live: boolean; problem: string | null } | null>(null);
  const action = useAction();
  return (
    <Card title="Files">
      {can('attachFile') ? (
        <label className="row">
          <span>Add a file (up to 10 MB, sound and video up to 45 MB)</span>
          <input
            type="file"
            aria-label="Add a file"
            disabled={action.busy}
            onChange={(e) => {
              const input = e.currentTarget;
              const chosen = input.files?.[0];
              if (chosen === undefined) return;
              void action
                .run(async () => {
                  const most = isMedia(chosen.name) ? 45 : 10;
                  if (chosen.size > most * 1024 * 1024) {
                    throw new Error(
                      `The file is larger than ${String(most)} MB. Attach a smaller one.`,
                    );
                  }
                  await call('attachFile', {
                    recordType,
                    recordId,
                    name: chosen.name,
                    data: await base64(chosen),
                  });
                })
                .then(() => {
                  input.value = '';
                  files.reload();
                });
            }}
          />
        </label>
      ) : null}
      <CloudFiles recordType={recordType} recordId={recordId} can={can} copied={files.reload} />
      <ErrorNote error={action.error ?? files.error} />
      {files.data?.length === 0 ? <Empty>No files yet.</Empty> : null}
      {online?.live === false ? (
        <p className="muted" role="status">
          {online.problem ?? 'Saved, but not online yet. SAM will try again soon.'}
        </p>
      ) : null}
      <ul className="list">
        {(files.data ?? []).map((f) => (
          <li key={f.id}>
            <button
              type="button"
              className="link"
              onClick={() => {
                void action.run(() => download(f));
              }}
            >
              {f.name}
            </button>{' '}
            <span className="muted small">
              {size(f.sizeBytes)} · {day(f.createdAt)}
              {f.uploadedByName === null ? '' : ` · ${f.uploadedByName}`}
            </span>{' '}
            {can('fileListen') && isMedia(f.name) ? (
              <button
                type="button"
                className="link"
                aria-label={`Listen to ${f.name}`}
                aria-expanded={listening === f.id}
                onClick={() => {
                  setListening(listening === f.id ? null : f.id);
                }}
              >
                Listen to it
              </button>
            ) : null}{' '}
            {can('fileLinks') ? (
              <button
                type="button"
                className="link"
                aria-label={`Share ${f.name}`}
                aria-expanded={sharing === f.id}
                onClick={() => {
                  setSharing(sharing === f.id ? null : f.id);
                }}
              >
                Share by link
              </button>
            ) : null}{' '}
            {shares.data !== null && can('sharePortalFile') ? (
              <label className="check inline">
                <input
                  type="checkbox"
                  aria-label={`Show ${f.name} in the customer portal`}
                  checked={ticked[f.id] ?? shares.data.includes(f.id)}
                  onChange={(e) => {
                    const shared = e.target.checked;
                    setTicked((old) => ({ ...old, [f.id]: shared }));
                    void action
                      .run(async () => {
                        setOnline(await call('sharePortalFile', { fileId: f.id, shared }));
                      })
                      .then((ok) => {
                        if (!ok) setTicked((old) => ({ ...old, [f.id]: !shared }));
                      });
                  }}
                />
                In their portal
              </label>
            ) : null}{' '}
            {f.canDelete && can('deleteFile') ? (
              <button
                type="button"
                className="link"
                aria-label={`Delete file ${f.name}`}
                onClick={() => {
                  void action.run(() => call('deleteFile', { id: f.id })).then(files.reload);
                }}
              >
                Delete
              </button>
            ) : null}
            {listening === f.id ? <FileListen file={f} can={can} /> : null}
            {sharing === f.id ? <FileLinks file={f} can={can} /> : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Who changed which field and when, newest first: "Owner: Ana → Ben, by Sam, 2 days ago". */
export function HistoryCard({
  recordType,
  recordId,
  version,
  can,
  undone,
}: {
  recordType: 'contact' | 'company' | 'deal';
  recordId: string;
  /** The record's last change time, so the list loads again after an edit. */
  version: string | undefined;
  can: Can;
  /** After an AI change was put back, so the record loads again. */
  undone: () => void;
}) {
  const first = useLoad<{ items: RecordChange[]; nextCursor: string | null }>(
    'history',
    { type: recordType, id: recordId, limit: 20 },
    [version],
  );
  const [older, setOlder] = useState<{ items: RecordChange[]; nextCursor: string | null }>({
    items: [],
    nextCursor: null,
  });
  const action = useAction();
  const items = [...(first.data?.items ?? []), ...older.items];
  const next = older.items.length > 0 ? older.nextCursor : (first.data?.nextCursor ?? null);
  return (
    <Card title="History">
      <ErrorNote error={action.error ?? first.error} />
      {first.data?.items.length === 0 ? <Empty>No changes yet.</Empty> : null}
      {can('restoreRecords') && items.length > 0 ? (
        <p>
          <a href={restoreLink(recordType, [recordId])}>Bring this back to a past date</a>
        </p>
      ) : null}
      <ul className="list" aria-label="Change history">
        {items.map((c) => (
          <li key={c.id}>
            <strong>{c.label}:</strong> {c.from ?? 'empty'} → {c.to ?? 'empty'}
            <span className="muted small">
              , by {c.changedByName}, <span title={when(c.changedAt)}>{ago(c.changedAt)}</span>
            </span>{' '}
            {c.changedBy === 'ai' && can('undoAiChanges') ? (
              <UndoOne
                changeId={c.id}
                label={c.label}
                done={() => {
                  first.reload();
                  undone();
                }}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {next === null ? null : (
        <button
          type="button"
          className="link"
          disabled={action.busy}
          onClick={() => {
            void action.run(async () => {
              const page = await call<{ items: RecordChange[]; nextCursor: string | null }>(
                'history',
                { type: recordType, id: recordId, limit: 20, after: next },
              );
              setOlder((o) => ({
                items: [...o.items, ...page.items],
                nextCursor: page.nextCursor,
              }));
            });
          }}
        >
          Show older changes
        </button>
      )}
    </Card>
  );
}

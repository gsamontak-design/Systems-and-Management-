import { useState, type ReactNode } from 'react';
import { call } from '../api.js';
import { flipsColours, inboxDocument, type InboxView } from '../inboxPreview.js';
import { ActionButton, CopyBox } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';
import type { SavedBlock } from './EmailBlockInputs.js';
import { EmailDesigner } from './EmailDesigner.js';

/** Cards and controls around emails: folders, saved blocks, the check and preview, links. */
type Can = (op: string) => boolean;

// ---------------------------------------------------------------- Folders

type Kind = 'email' | 'form' | 'page';
interface FolderList {
  folders: { id: string; name: string; count: number; total: number }[];
  placed: Record<string, string>;
}
const NONE = 'none';

/** Folders on a list screen: the one looked at, a bar to pick it, and a choice per row. */
export function useFolders(kind: Kind, can: Can) {
  const list = useLoad<FolderList>(can('folders') ? 'folders' : null, { kind });
  const [at, setAt] = useState('');
  const placed = list.data?.placed ?? {};
  const folders = list.data?.folders ?? [];
  // Someone else may have deleted the folder that is looked at.
  const now = at === NONE || folders.some((f) => f.id === at) ? at : '';
  return {
    used: folders.length > 0,
    shown: <T extends { id: string }>(things: T[]) =>
      things.filter(
        ({ id }) => now === '' || (now === NONE ? placed[id] === undefined : placed[id] === now),
      ),
    bar: (
      <FolderBar
        folders={folders}
        value={now}
        onPick={setAt}
        can={can}
        reload={list.reload}
        error={list.error}
      />
    ),
    cell: (id: string, name: string): ReactNode => (
      <FolderCell
        kind={kind}
        id={id}
        name={name}
        folders={folders}
        value={placed[id] ?? ''}
        can={can}
        reload={list.reload}
      />
    ),
  };
}

function FolderCell({
  kind,
  id,
  name,
  folders,
  value,
  can,
  reload,
}: {
  kind: Kind;
  id: string;
  name: string;
  folders: FolderList['folders'];
  value: string;
  can: Can;
  reload: () => void;
}) {
  // Kept here too, so the choice shows at once.
  const [picked, setPicked] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  if (!can('moveToFolder')) return folders.find((f) => f.id === value)?.name ?? '—';
  return (
    <>
      <select
        aria-label={`Folder for ${name}`}
        value={picked ?? value}
        disabled={busy}
        onChange={(e) => {
          const folderId = e.target.value;
          setPicked(folderId);
          void run(() =>
            call('moveToFolder', { kind, id, folderId: folderId === '' ? null : folderId }),
          ).then((ok) => {
            if (ok) reload();
            else setPicked(null);
          });
        }}
      >
        <option value="">No folder</option>
        {folders.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </select>
      <ErrorNote error={error} />
    </>
  );
}

function FolderBar({
  folders,
  value,
  onPick,
  can,
  reload,
  error,
}: {
  folders: FolderList['folders'];
  value: string;
  onPick: (id: string) => void;
  can: Can;
  reload: () => void;
  error: string | null;
}) {
  const [name, setName] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const action = useAction();
  const chosen = folders.find((f) => f.id === value);
  const save = () =>
    action.run(async () => {
      if (renaming && chosen !== undefined) await call('renameFolder', { id: chosen.id, name });
      else onPick((await call<{ id: string }>('createFolder', { name })).id);
      setName(null);
      reload();
    });
  if (!can('folders')) return null;
  return (
    <div className="row" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
      {folders.length === 0 ? null : (
        <select
          aria-label="Show folder"
          value={value}
          onChange={(e) => {
            onPick(e.target.value);
          }}
        >
          <option value="">All folders</option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name} ({f.count})
            </option>
          ))}
          <option value={NONE}>Not in a folder</option>
        </select>
      )}
      {!can('createFolder') ? null : name === null ? (
        <>
          <button
            type="button"
            className="small"
            onClick={() => {
              setRenaming(false);
              setName('');
            }}
          >
            New folder
          </button>
          {chosen === undefined ? null : (
            <>
              <button
                type="button"
                className="small"
                onClick={() => {
                  setRenaming(true);
                  setName(chosen.name);
                }}
              >
                Rename folder
              </button>
              <ActionButton
                label="Delete folder"
                confirm={`Delete the folder "${chosen.name}"? The ${String(chosen.total)} emails, forms and pages in it stay, without a folder.`}
                run={() => call('deleteFolder', { id: chosen.id })}
                done={() => {
                  onPick('');
                  reload();
                }}
              />
            </>
          )}
        </>
      ) : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            aria-label="Folder name"
            maxLength={60}
            placeholder="e.g. Spring"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          <button
            type="submit"
            className="small primary"
            disabled={action.busy || name.trim() === ''}
          >
            Save folder
          </button>
          <button
            type="button"
            className="small"
            onClick={() => {
              setName(null);
            }}
          >
            Cancel
          </button>
        </form>
      )}
      <ErrorNote error={action.error ?? error} />
    </div>
  );
}

// ---------------------------------------------------------------- Saved blocks

export function SavedBlocksCard({ can }: { can: Can }) {
  const list = useLoad<SavedBlock[]>('savedBlocks');
  const [open, setOpen] = useState<SavedBlock | null>(null);
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const { busy, error, run } = useAction();
  if (list.data === null || list.data.length === 0) return <ErrorNote error={list.error} />;
  return (
    <Card title="Saved blocks">
      <p className="muted">
        Parts kept once for many emails. A change here goes into every email that isn’t sent yet;
        emails already sent stay as they were.
      </p>
      <ul className="plain">
        {list.data.map((b) => (
          <li key={b.id} className="row spread">
            <span>
              <strong>{b.name}</strong>{' '}
              <span className="muted">
                {b.usedBy.length === 0
                  ? 'not used'
                  : `in ${b.usedBy.map((t) => t.name).join(', ')}`}
              </span>
            </span>
            <span className="row">
              {can('updateSavedBlock') ? (
                <button
                  type="button"
                  className="small"
                  aria-label={`Change ${b.name}`}
                  onClick={() => {
                    setOpen(b);
                    setName(b.name);
                    setBody(b.body);
                  }}
                >
                  Change
                </button>
              ) : null}
              {can('deleteSavedBlock') && b.usedBy.length === 0 ? (
                <ActionButton
                  label="Delete"
                  confirm={`Delete the saved block "${b.name}"?`}
                  run={() => call('deleteSavedBlock', { id: b.id })}
                  done={list.reload}
                />
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      {open === null ? null : (
        <div key={open.id}>
          <Field label="Block name">
            <input
              value={name}
              maxLength={100}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
          <EmailDesigner body={open.body} onChange={setBody} part />
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={busy || name.trim() === ''}
              onClick={() => {
                void run(() =>
                  call('updateSavedBlock', { id: open.id, block: { name, body } }),
                ).then((ok) => {
                  if (!ok) return;
                  setOpen(null);
                  list.reload();
                });
              }}
            >
              Save everywhere
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(null);
              }}
            >
              Cancel
            </button>
          </div>
          <ErrorNote error={error} />
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Before sending

interface Preview {
  from: { name: string; address: string };
  subject: string;
  snippet: string;
  html: string;
}

/** How the email about looks to one person in Gmail or Outlook. */
export function InboxPreviewCard({
  templateId,
  contactId,
  about,
}: {
  templateId: string;
  contactId: string;
  about: About;
}) {
  const r = useLoad<Preview>('inboxPreview', { templateId, contactId, ...about });
  const [view, setView] = useState<InboxView>({
    app: 'gmail',
    phone: false,
    dark: false,
    pictures: true,
  });
  const pick = (patch: Partial<InboxView>) => {
    setView({ ...view, ...patch });
  };
  const app = view.app === 'gmail' ? 'Gmail' : 'Outlook';
  const choice = (label: string, on: boolean, patch: Partial<InboxView>) => (
    <button
      type="button"
      className={on ? 'small primary' : 'small'}
      aria-pressed={on}
      onClick={() => {
        pick(patch);
      }}
    >
      {label}
    </button>
  );
  return (
    <Card title="In their inbox">
      <p className="muted">
        About how it looks, worked out on this computer. It is not a picture of the real {app},
        which can differ in details. To be sure, send yourself a test.
      </p>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <span className="row" role="group" aria-label="Mail app">
          {choice('Gmail', view.app === 'gmail', { app: 'gmail' })}
          {choice('Outlook', view.app === 'outlook', { app: 'outlook' })}
        </span>
        <span className="row" role="group" aria-label="Seen on">
          {choice('On a computer', !view.phone, { phone: false })}
          {choice('On a phone', view.phone, { phone: true })}
        </span>
        <label className="check">
          <input
            type="checkbox"
            checked={view.dark}
            onChange={(e) => {
              pick({ dark: e.target.checked });
            }}
          />
          In dark mode
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={!view.pictures}
            onChange={(e) => {
              pick({ pictures: !e.target.checked });
            }}
          />
          Pictures off
        </label>
      </div>
      {r.data === null ? (
        r.error === null ? (
          <Loading what="preview" />
        ) : (
          <ErrorNote error={r.error} />
        )
      ) : (
        <>
          <div
            className={`inbox-line${view.phone ? ' phone' : ''}${view.dark ? ' dark' : ''}`}
            aria-label="In the list of emails"
            role="group"
          >
            <strong>{r.data.from.name}</strong>
            <span>
              {r.data.subject} <span className="snippet">{r.data.snippet}</span>
            </span>
          </div>
          <iframe
            title="Inbox preview"
            className={view.phone ? 'email-preview phone' : 'email-preview'}
            sandbox=""
            srcDoc={inboxDocument(r.data.html, view)}
          />
          {view.dark && !flipsColours(view) ? (
            <p className="muted small">
              Gmail in a browser keeps an email’s own colours in dark mode, so it looks the same.
            </p>
          ) : view.dark ? (
            <p className="muted small">
              Apps change colours in the dark in their own ways. This shows them all flipped, which
              is the strongest.
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}

/** Goes over an email for what spam filters dislike, before it is sent. */
export function EmailCheckCard({ templateId, can }: { templateId: string; can: Can }) {
  const r = useLoad<{ findings: { level: 'fix' | 'look'; text: string }[]; kilobytes: number }>(
    'emailCheck',
    { templateId },
  );
  const [sender, setSender] = useState<{
    domain: string;
    sharedDomain: boolean;
    findings: { title: string; state: 'good' | 'fix' | 'unsure'; says: string }[];
  } | null>(null);
  const { busy, error, run } = useAction();
  if (r.data === null) return <ErrorNote error={r.error} />;
  return (
    <Card title="Spam check">
      {r.data.findings.length === 0 ? (
        <p>
          <Badge tone="good">Nothing found</Badge>
        </p>
      ) : (
        <ul className="plain">
          {r.data.findings.map((f) => (
            <li key={f.text}>
              <Badge tone={f.level === 'fix' ? 'bad' : 'warn'}>
                {f.level === 'fix' ? 'Fix this' : 'Worth a look'}
              </Badge>{' '}
              {f.text}
            </li>
          ))}
        </ul>
      )}
      {sender === null ? null : sender.sharedDomain ? (
        <p>Your mail service looks after proving that emails from {sender.domain} are yours.</p>
      ) : (
        <ul className="plain">
          {sender.findings.map((f) => (
            <li key={f.title}>
              <Badge tone={f.state === 'good' ? 'good' : f.state === 'fix' ? 'bad' : 'warn'}>
                {f.state === 'good' ? 'Fine' : f.state === 'fix' ? 'Fix this' : 'Not sure'}
              </Badge>{' '}
              {f.title}: {f.says}
            </li>
          ))}
        </ul>
      )}
      {can('checkSender') && sender === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setSender(await call('checkSender', {}));
            });
          }}
        >
          Check the sending address too
        </button>
      ) : null}
      <ErrorNote error={error} />
      <p className="muted">
        This finds common mistakes; the mail services decide for themselves, so nothing can promise
        the inbox. The email’s words and design take up {r.data.kilobytes} KB.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- Details of a deal or ticket

export interface About {
  dealId?: string;
  ticketId?: string;
}
interface Records {
  deals: { id: string; name: string }[];
  tickets: { id: string; name: string }[];
}

/** Whether an email may have details of a deal or ticket in it (saved blocks can as well). */
export const usesRecords = (t: { subject: string; body: string } | undefined): boolean =>
  t !== undefined && /\{\{\s*(?:deal|ticket)\.|^:: saved /m.test(`${t.subject}\n${t.body}`);

/** Which deal and ticket the email is about. */
export function AboutPicker({
  contactId,
  value,
  onChange,
}: {
  contactId: string;
  value: About;
  onChange: (about: About) => void;
}) {
  const r = useLoad<Records>('emailRecords', { contactId });
  if (r.data === null) return <ErrorNote error={r.error} />;
  const { deals, tickets } = r.data;
  const pick = (
    label: string,
    key: keyof About,
    newest: string,
    list: { id: string; name: string }[],
  ) =>
    list.length === 0 ? null : (
      <Field label={label}>
        <select
          value={value[key] ?? ''}
          onChange={(e) => {
            const { [key]: _old, ...rest } = value;
            onChange(e.target.value === '' ? rest : { ...rest, [key]: e.target.value });
          }}
        >
          <option value="">{newest}</option>
          {list.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </select>
      </Field>
    );
  return (
    <>
      {pick('Deal the email is about', 'dealId', 'Their newest open deal', deals)}
      {pick('Ticket the email is about', 'ticketId', 'Their newest open ticket', tickets)}
    </>
  );
}

/** Which deal and ticket the preview used, and why it wouldn't go out. */
export function UsedNote({
  used,
}: {
  used: {
    deal: { name: string } | null;
    ticket: { name: string } | null;
    problem: string | null;
  };
}) {
  const from = [
    ...(used.deal === null ? [] : [`the deal “${used.deal.name}”`]),
    ...(used.ticket === null ? [] : [`the ticket “${used.ticket.name}”`]),
  ];
  return (
    <>
      {from.length === 0 ? null : <p className="muted">Uses details of {from.join(' and ')}.</p>}
      {used.problem === null ? null : (
        <p role="alert">
          <Badge tone="warn">Would not be sent</Badge> {used.problem}.
        </p>
      )}
    </>
  );
}

// ---------------------------------------------------------------- On a contact's page

/** What this person might like, from what other customers bought. */
export function SuggestedCard({ contactId }: { contactId: string }) {
  const r = useLoad<
    {
      productId: string;
      name: string;
      price: string | null;
      why: 'bought_together' | 'popular';
      customers: number;
    }[]
  >('suggestedProducts', { contactId });
  if (r.data === null || r.data.length === 0) return <ErrorNote error={r.error} />;
  return (
    <Card title="Products to suggest">
      <ul className="plain">
        {r.data.map((p) => (
          <li key={p.productId}>
            <strong>{p.name}</strong> {p.price ?? ''}{' '}
            <span className="muted">
              {p.why === 'bought_together'
                ? `${String(p.customers)} customers who bought the same as them also bought this`
                : `${String(p.customers)} customers bought this`}
            </span>
          </li>
        ))}
      </ul>
      <p className="muted">
        Counted from orders and invoices. Put “Suggested products” in an email to show each person
        their own.
      </p>
    </Card>
  );
}

/** One person's own email preferences page, to copy into a chat or a letter. */
export function PreferenceLinkCard({ contactId, can }: { contactId: string; can: Can }) {
  const [link, setLink] = useState<{ url: string | null; topics: boolean } | null>(null);
  const { busy, error, run } = useAction();
  if (!can('preferenceLink')) return null;
  return (
    <Card title="Email preferences page">
      {link === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setLink(await call('preferenceLink', { contactId }));
            });
          }}
        >
          Get their link
        </button>
      ) : link.url === null ? (
        <p>
          SAM has no web address yet, so there is no page to link to. Connect the website relay in
          Settings first.
        </p>
      ) : (
        <>
          <CopyBox label="Their own link" value={link.url} />
          <p className="muted">
            {link.topics
              ? 'They can choose which topics they get, or stop all marketing emails.'
              : 'They can stop all marketing emails. To let them choose, add email topics under Marketing > Emails, and keep your website relay up to date.'}{' '}
            Send it only to them: whoever opens it can change what they get.
          </p>
        </>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Personal details

/** On the Fields screen: birthday, age and gender are asked for, never guessed. */
export function PersonalDetailsCard({ can, onAdded }: { can: Can; onAdded: () => void }) {
  const r = useLoad<{ key: string; label: string; added: boolean }[]>('personalDetails');
  const { busy, error, run } = useAction();
  if (r.data === null) return <ErrorNote error={r.error} />;
  return (
    <Card title="Birthday, age and gender">
      <p className="muted">
        SAM never guesses these from a name, a picture or what someone buys, and its AI never fills
        them in by itself. Add a field if you need one, then ask people or let them say so in a
        form. Every one is optional, and lists can use them.
      </p>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        {r.data.map((d) =>
          d.added ? (
            <Badge key={d.key} tone="good">
              {d.label}: added
            </Badge>
          ) : can('addPersonalDetail') ? (
            <button
              key={d.key}
              type="button"
              className="small"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await call('addPersonalDetail', { key: d.key });
                  r.reload();
                  onAdded();
                });
              }}
            >
              Add “{d.label}”
            </button>
          ) : null,
        )}
      </div>
      <ErrorNote error={error} />
    </Card>
  );
}

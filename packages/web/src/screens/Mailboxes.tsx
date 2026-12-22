import { useState, type ReactNode } from 'react';
import { call, day } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { OwnerSelect, useTeam, type Team } from '../owners.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

/** server's MailboxStatus. */
export interface Mailbox {
  id: string;
  name: string;
  email: string | null;
  userId: string | null;
  fromName: string | null;
  isDefault: boolean;
  saveFrom: string | null;
  readsReplies: boolean;
  newMailContacts: boolean;
  logAddress: string | null;
  problem: string | null;
}

/** Every mailbox: its name, who sends from it, and whether its email is saved. */
export function MailboxesCard({
  boxes,
  reload,
  addForm,
}: {
  boxes: Mailbox[];
  reload: () => void;
  /** The form that connects one more. */
  addForm: (done: () => void) => ReactNode;
}) {
  const team = useTeam();
  const [adding, setAdding] = useState(false);
  if (boxes.length === 0) return null;
  return (
    <Card title="Your mailboxes">
      <p className="muted">
        Connect one for each person or brand. An answer goes out from the mailbox the question came
        to, and a person’s own email from theirs. Everything else is sent from the default one.
      </p>
      {boxes.map((b) => (
        <MailboxRow
          // Starts afresh with what was saved.
          key={`${b.id} ${b.name} ${b.userId ?? ''} ${b.fromName ?? ''} ${b.saveFrom ?? ''}`}
          box={b}
          team={team}
          reload={reload}
        />
      ))}
      {adding ? (
        addForm(() => {
          setAdding(false);
          reload();
        })
      ) : (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add another mailbox
        </button>
      )}
      <NeverSave />
    </Card>
  );
}

function MailboxRow({ box, team, reload }: { box: Mailbox; team: Team; reload: () => void }) {
  const saving = box.saveFrom !== null;
  const [name, setName] = useState(box.name);
  const [userId, setUserId] = useState(box.userId);
  const [fromName, setFromName] = useState(box.fromName ?? '');
  const [save, setSave] = useState(saving);
  const [days, setDays] = useState(saving ? '' : '30');
  const { busy, error, run } = useAction();
  return (
    <form
      className="connection form-grid mailbox-form"
      aria-label={`Mailbox ${box.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        const patch = {
          name,
          userId,
          fromName: fromName.trim() === '' ? null : fromName,
          ...(save
            ? days === ''
              ? {}
              : { save: { days: Number(days) } }
            : saving
              ? { save: null }
              : {}),
        };
        void run(() => call('updateMailbox', { id: box.id, patch })).then((ok) => {
          if (ok) reload();
        });
      }}
    >
      <div className="row spread">
        <strong>{box.email ?? 'Enter its password again'}</strong>
        {box.isDefault ? <Badge tone="good">Default</Badge> : null}
      </div>
      {box.problem === null ? null : <p className="error">{box.problem}</p>}
      <Field label="What you call it">
        <input
          required
          maxLength={80}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="Who sends from it">
        <OwnerSelect
          team={team}
          label="Who sends from it"
          nobody="The business or a brand"
          value={userId}
          onChange={setUserId}
        />
      </Field>
      <Field label="Name customers see (optional)">
        <input
          maxLength={100}
          value={fromName}
          onChange={(e) => {
            setFromName(e.target.value);
          }}
        />
      </Field>
      {box.readsReplies ? (
        <>
          <label className="check">
            <input
              type="checkbox"
              checked={save}
              onChange={(e) => {
                setSave(e.target.checked);
              }}
            />
            Save email with contacts, sent and received, on their timeline and in the team inbox
          </label>
          {save ? (
            <Field label="How far back to read">
              <select
                value={days}
                onChange={(e) => {
                  setDays(e.target.value);
                }}
              >
                {saving ? <option value="">Since {day(box.saveFrom)} (as now)</option> : null}
                <option value="0">Only new email</option>
                <option value="7">The last 7 days</option>
                <option value="30">The last 30 days</option>
                <option value="90">The last 90 days</option>
                <option value="365">The last year</option>
              </select>
            </Field>
          ) : null}
          <p className="muted small">
            Email with people who are not contacts is never saved. Older email is read a little at a
            time, and starts no automations.
          </p>
        </>
      ) : (
        <p className="muted small">
          To save its email, connect it again with “Read replies” turned on.
        </p>
      )}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" disabled={busy}>
          Save mailbox
        </button>
        {box.isDefault ? null : (
          <ActionButton
            label="Make it the default"
            run={() => call('updateMailbox', { id: box.id, patch: { isDefault: true } })}
            done={reload}
          />
        )}
        {box.id === 'main' ? null : (
          <ActionButton
            label="Take it out"
            confirm={`Disconnect ${box.email ?? box.name}? Email already saved stays.`}
            run={() => call('removeMailbox', { id: box.id })}
            done={reload}
          />
        )}
      </div>
      {box.id === 'main' || !box.readsReplies ? null : (
        <ActionButton
          label={
            box.newMailContacts
              ? 'Stop adding new people who write to contacts'
              : 'Add new people who write to contacts'
          }
          run={() => call('setNewMailContacts', { id: box.id, on: !box.newMailContacts })}
          done={reload}
        />
      )}
      {box.logAddress === null ? null : (
        <details>
          <summary>Save an email from your phone</summary>
          <p className="muted small">
            Forward it to this address, or put the address in BCC when you write to a customer. You
            can also write #log in the subject. Only email from your team’s own addresses counts,
            and SAM asks first when it can’t be sure who sent it.
          </p>
          <CopyBox label="Address to save email" value={box.logAddress} />
        </details>
      )}
    </form>
  );
}

function NeverSave() {
  const saved = useLoad<string[]>('neverSaveMail');
  const [draft, setDraft] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  if (saved.data === null) return <ErrorNote error={saved.error} />;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const addresses = (draft ?? '').split(/[\s,;]+/).filter((x) => x !== '');
        void run(() => call('saveNeverSaveMail', { addresses })).then((ok) => {
          if (!ok) return;
          setDraft(null);
          setNote('Saved.');
          saved.reload();
        });
      }}
    >
      <Field label="Never save email from or to these (one address or domain on each line)">
        <textarea
          rows={3}
          placeholder={'doctor@clinic.com\nbank.com'}
          value={draft ?? saved.data.join('\n')}
          onChange={(e) => {
            setDraft(e.target.value);
            setNote(null);
          }}
        />
      </Field>
      <div className="row">
        <button type="submit" disabled={busy || draft === null}>
          Save private addresses
        </button>
        {note === null ? null : <span role="status">{note}</span>}
      </div>
      <ErrorNote error={error} />
    </form>
  );
}

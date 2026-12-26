import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton } from '../kit.js';
import type { CustomField } from '../recordFields.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** What each kind of question is called on screen. */
export const ANSWER_NAMES: Record<string, string> = {
  email: 'Email address',
  text: 'Short text',
  textarea: 'Long text',
  phone: 'Phone number',
  number: 'Number',
  date: 'Date',
  select: 'Pick one',
  choices: 'Pick several',
  checkbox: 'One tick box',
  file: 'A picture or PDF',
};

/** The options of a question, typed with commas between them. */
export function ChoicesInput({
  label,
  options,
  onChange,
}: {
  label: string;
  options: string[];
  onChange: (options: string[]) => void;
}) {
  // Kept as typed, so a comma at the end doesn't vanish while someone is typing.
  const [text, setText] = useState(options.join(', '));
  return (
    <input
      aria-label={label}
      placeholder="Choice A, Choice B"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(
          e.target.value
            .split(',')
            .map((o) => o.trim())
            .filter((o) => o !== ''),
        );
      }}
    />
  );
}

/** Where an answer goes: the contact, one of your own fields, or the deal the form makes. */
export function SaveAnswer({
  label,
  type,
  value,
  onChange,
}: {
  label: string;
  type: string;
  value: string;
  onChange: (saveTo: string) => void;
}) {
  const contact = useLoad<CustomField[]>('customFields', { objectType: 'contact' });
  const deal = useLoad<CustomField[]>('customFields', { objectType: 'deal' });
  const fits = (f: CustomField) => type !== 'choices' || f.type === 'text';
  const own = (contact.data ?? []).filter(fits);
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    >
      <option value="">Keep with the answer only</option>
      <option value="email">Save as email</option>
      <option value="firstName">Save as first name</option>
      <option value="lastName">Save as last name</option>
      <option value="phone">Save as phone</option>
      {type === 'checkbox' || value === 'ads' ? (
        <option value="ads">Permission for advertising services</option>
      ) : null}
      {own.length === 0 ? null : (
        <optgroup label="Your own fields">
          {own.map((f) => (
            <option key={f.key} value={`custom.${f.key}`}>
              {f.label}
            </option>
          ))}
        </optgroup>
      )}
      <optgroup label="The deal">
        <option value="deal.name">What the deal is for</option>
        {type === 'number' || value === 'deal.amount' ? (
          <option value="deal.amount">Deal amount</option>
        ) : null}
        {(deal.data ?? []).filter(fits).map((f) => (
          <option key={f.key} value={`deal.custom.${f.key}`}>
            Deal: {f.label}
          </option>
        ))}
      </optgroup>
    </select>
  );
}

export interface FormRules {
  closeAfter: number | null;
  closeOn: string | null;
  closedMessage: string | null;
  deal: { pipelineId: string } | null;
}

/** When a form closes, and whether its entries make deals. */
export function FormRulesFields({
  value,
  onChange,
}: {
  value: FormRules;
  onChange: (next: FormRules) => void;
}) {
  const pipelines = useLoad<{ id: string; name: string }[]>('pipelines');
  const set = (patch: Partial<FormRules>) => {
    onChange({ ...value, ...patch });
  };
  return (
    <>
      <Field label="Close after this many entries (empty for no limit)">
        <input
          type="number"
          min={1}
          value={value.closeAfter ?? ''}
          onChange={(e) => {
            set({ closeAfter: e.target.value === '' ? null : Number(e.target.value) });
          }}
        />
      </Field>
      <Field label="Last day it is open (empty for always)">
        <input
          type="date"
          value={value.closeOn ?? ''}
          onChange={(e) => {
            set({ closeOn: e.target.value === '' ? null : e.target.value });
          }}
        />
      </Field>
      {value.closeAfter === null && value.closeOn === null ? null : (
        <div className="wide">
          <Field label="What people see once it is closed">
            <input
              maxLength={500}
              placeholder="This form is closed. Thank you for your interest."
              value={value.closedMessage ?? ''}
              onChange={(e) => {
                set({ closedMessage: e.target.value === '' ? null : e.target.value });
              }}
            />
          </Field>
        </div>
      )}
      <Field label="Make a deal from each entry">
        <select
          value={value.deal?.pipelineId ?? ''}
          onChange={(e) => {
            set({ deal: e.target.value === '' ? null : { pipelineId: e.target.value } });
          }}
        >
          <option value="">No deal</option>
          {(pipelines.data ?? []).map((p) => (
            <option key={p.id} value={p.id}>
              Yes, in {p.name}
            </option>
          ))}
        </select>
      </Field>
      {value.deal === null ? null : (
        <p className="muted wide">
          Someone who already has an open deal there gets its empty details filled in, not a second
          deal.
        </p>
      )}
    </>
  );
}

export interface FormState {
  closed: boolean;
  message: string;
  entries: number;
  left: number | null;
  closesAt: string | null;
}

/** How many entries a form has, and whether it still takes more. */
export function FormStateLine({ state }: { state: FormState }) {
  return (
    <p>
      {state.closed ? <Badge tone="warn">closed</Badge> : <Badge tone="good">open</Badge>}{' '}
      {state.entries === 1 ? '1 entry' : `${String(state.entries)} entries`} so far
      {state.left === null || state.closed ? '' : `, closes after ${String(state.left)} more`}
      {state.closesAt === null || state.closed ? '' : `, closes ${when(state.closesAt)}`}
    </p>
  );
}

interface HeldEntry {
  id: string;
  formName: string;
  email: string | null;
  reason: 'blocked' | 'closed' | 'too_fast' | 'incomplete';
  detail: string | null;
  answers: { question: string; answer: string }[];
  receivedAt: string;
}
const HELD_WHY: Record<HeldEntry['reason'], string> = {
  blocked: 'You blocked this sender',
  closed: 'It came after the form closed',
  too_fast: 'It was filled in faster than a person can type, so it may be spam',
  incomplete: 'Something in it is missing or not right',
};

/** What happens to files people send, or why nobody is asked for one yet. */
export function FormFilesNote({ takesFiles }: { takesFiles: boolean }) {
  return takesFiles ? (
    <p className="muted">
      Files (pictures and PDF, 5 MB at most) are saved on the person who sent them within a few
      minutes. An automation that starts with “form.file” can read the document. The website keeps a
      file for 30 days at most, so check waiting entries before then.
    </p>
  ) : (
    <p>
      <Badge tone="warn">not shown yet</Badge> The question for a file is left out on your website:
      the online relay is not connected, or is an older version that can’t take files. The other
      questions work.
    </p>
  );
}

/** Entries that did not go straight in. Nothing is thrown away until a person says so. */
export function HeldEntriesCard({ can }: { can: Can }) {
  const held = useLoad<HeldEntry[]>('heldEntries');
  if (held.error !== null) return <ErrorNote error={held.error} />;
  if (held.data === null || held.data.length === 0) return null;
  return (
    <Card title={`Waiting for you to check (${String(held.data.length)})`}>
      <p className="muted">These entries did not go straight in. Add each one or throw it away.</p>
      <ul className="plain">
        {held.data.map((h) => (
          <li key={h.id}>
            <strong>{h.email ?? 'No email address'}</strong>{' '}
            <span className="muted">
              {h.formName} · {when(h.receivedAt)}
            </span>
            <div>
              <Badge tone="warn">{HELD_WHY[h.reason]}</Badge>
            </div>
            <ul className="plain">
              {h.answers.map((a) => (
                <li key={a.question}>
                  <span className="muted">{a.question}:</span> {a.answer}
                </li>
              ))}
            </ul>
            {can('decideHeldEntry') ? (
              <div className="row">
                {h.email === null ? null : (
                  <ActionButton
                    label="Add it"
                    run={() => call('decideHeldEntry', { id: h.id, add: true })}
                    done={held.reload}
                  />
                )}
                <ActionButton
                  label="Throw away"
                  confirm="Throw this entry away? You can’t get it back."
                  run={() => call('decideHeldEntry', { id: h.id, add: false })}
                  done={held.reload}
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Addresses and domains whose entries wait for a person instead of going in. */
export function BlockedSendersCard({ can }: { can: Can }) {
  const list = useLoad<{ address: string }[]>('blockedSenders');
  const [address, setAddress] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card title="Blocked senders">
      <p className="muted">
        Form entries from these addresses don’t go in. They wait on this page, so you never lose a
        real one.
      </p>
      <ErrorNote error={list.error} />
      {list.data === null ? null : list.data.length === 0 ? (
        <Empty>Nobody is blocked.</Empty>
      ) : (
        <ul className="plain">
          {list.data.map((b) => (
            <li key={b.address} className="row">
              <span>{b.address.includes('@') ? b.address : `Everyone at ${b.address}`}</span>
              {can('unblockSender') ? (
                <ActionButton
                  label={`Unblock ${b.address}`}
                  run={() => call('unblockSender', { address: b.address })}
                  done={list.reload}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {can('blockSender') ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => call('blockSender', { address })).then((ok) => {
              if (!ok) return;
              setAddress('');
              list.reload();
            });
          }}
        >
          <Field label="Email address, or the part after the @ to block everyone there">
            <input
              required
              placeholder="spam.example"
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <button type="submit" disabled={busy}>
            Block
          </button>
        </form>
      ) : null}
    </Card>
  );
}

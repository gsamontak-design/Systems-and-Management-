import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, CopyBox, opt } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { ContactTabs, type Segment } from './ContactTools.js';
import { base64, size } from './RecordCards.js';

type Can = (op: string) => boolean;

// ---------------------------------------------------------------- A person's addresses

interface ContactEmail {
  address: string;
  label: 'work' | 'home' | 'other' | null;
  main: boolean;
  marketing: boolean;
}

interface Checked {
  problem: { kind: string; says: string; suggestion: string | null } | null;
  asked: boolean;
}

const KINDS = ['work', 'home', 'other'] as const;
const kindText = (v: string) => (v === 'work' ? 'Work' : v === 'home' ? 'At home' : 'Other');

/** A person's email addresses: which is the main one, and which gets marketing. */
export function EmailAddressesCard({
  contactId,
  version,
  can,
  onChange,
}: {
  contactId: string;
  /** The person's last change time, so the list loads again after an edit. */
  version: string;
  can: Can;
  onChange: () => void;
}) {
  const emails = useLoad<ContactEmail[]>('contactEmails', { contactId }, [version]);
  const [adding, setAdding] = useState('');
  const [kind, setKind] = useState('work');
  const [check, setCheck] = useState<(Checked & { address: string }) | null>(null);
  const action = useAction();
  const change = (op: string, args: Record<string, unknown>) =>
    action
      .run(() => call(op, { contactId, ...args }))
      .then((ok) => {
        if (!ok) return;
        setCheck(null);
        emails.reload();
        onChange();
      });
  const list = emails.data ?? [];
  const edits = can('addContactEmail');
  return (
    <Card title="Email addresses">
      {emails.data?.length === 0 ? <Empty>No email address yet.</Empty> : null}
      <ul className="list">
        {list.map((e) => (
          <li key={e.address}>
            <div className="row">
              <strong>{e.address}</strong>
              {edits ? (
                <select
                  aria-label={`Kind of address: ${e.address}`}
                  value={e.label ?? ''}
                  disabled={action.busy}
                  onChange={(x) => {
                    void change('labelContactEmail', { email: e.address, label: x.target.value });
                  }}
                >
                  {e.label === null ? <option value="">Kind…</option> : null}
                  {opt(KINDS, kindText).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : e.label === null ? null : (
                <span className="muted">{kindText(e.label)}</span>
              )}
              {e.main ? <Badge tone="good">Main</Badge> : null}
              {e.marketing && list.length > 1 ? <Badge>Gets marketing</Badge> : null}
            </div>
            <div className="row">
              {edits && !e.main ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Make ${e.address} the main address`}
                  onClick={() => void change('setMainEmail', { email: e.address })}
                >
                  Make main
                </button>
              ) : null}
              {edits && !e.marketing ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Send marketing to ${e.address}`}
                  onClick={() => void change('setMarketingEmail', { email: e.address })}
                >
                  Send marketing here
                </button>
              ) : null}
              {can('checkAddress') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Check ${e.address}`}
                  disabled={action.busy}
                  onClick={() => {
                    void action.run(async () => {
                      setCheck({
                        address: e.address,
                        ...(await call<Checked>('checkAddress', { email: e.address })),
                      });
                    });
                  }}
                >
                  Check it works
                </button>
              ) : null}
              {edits ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove ${e.address}`}
                  onClick={() => {
                    if (window.confirm(`Remove ${e.address} from this person?`))
                      void change('removeContactEmail', { email: e.address });
                  }}
                >
                  Remove
                </button>
              ) : null}
            </div>
            {check?.address === e.address ? (
              <p role="status">
                {check.problem !== null
                  ? `${check.problem.says}.`
                  : check.asked
                    ? 'Looks right, and this domain takes email. Only a real email can show whether this exact mailbox exists.'
                    : 'It is written correctly, but SAM could not look up the domain. Check your internet connection.'}{' '}
                {check.problem?.suggestion != null && can('correctAddress') ? (
                  <button
                    type="button"
                    onClick={() =>
                      void change('correctAddress', {
                        from: e.address,
                        to: check.problem?.suggestion,
                      })
                    }
                  >
                    Change to {check.problem.suggestion}
                  </button>
                ) : null}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      {edits ? (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void change('addContactEmail', { address: { email: adding, label: kind } }).then(() => {
              setAdding('');
            });
          }}
        >
          <input
            type="email"
            aria-label="Another email address"
            placeholder="Another email address"
            required
            value={adding}
            onChange={(e) => {
              setAdding(e.target.value);
            }}
          />
          <select
            aria-label="Kind of new address"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
            }}
          >
            {opt(KINDS, kindText).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <button type="submit" disabled={action.busy}>
            Add address
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? emails.error} />
      {list.length > 1 ? (
        <p className="muted small">
          SAM knows this person by any of these. If they unsubscribe at one, no address gets
          marketing.
        </p>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------- Copies and files on one email

export interface Extras {
  cc: string;
  bcc: string;
  fileIds: string[];
}
export const NO_EXTRAS: Extras = { cc: '', bcc: '', fileIds: [] };

const addresses = (text: string) => text.split(/[\s,;]+/).filter((a) => a !== '');

/** What sendEmail takes for the copies and files chosen. */
export const extraArgs = (x: Extras) => ({
  ...(addresses(x.cc).length === 0 ? {} : { cc: addresses(x.cc) }),
  ...(addresses(x.bcc).length === 0 ? {} : { bcc: addresses(x.bcc) }),
  ...(x.fileIds.length === 0 ? {} : { fileIds: x.fileIds }),
});

/** Copies and files for an email to one person. */
export function SendExtras({
  contactId,
  value,
  can,
  onChange,
  onFile,
}: {
  contactId: string;
  value: Extras;
  can: Can;
  onChange: (v: Extras) => void;
  onFile?: () => void;
}) {
  const files = useLoad<{ id: string; name: string; sizeBytes: number }[]>(
    can('files') ? 'files' : null,
    { recordType: 'contact', recordId: contactId },
  );
  const action = useAction();
  return (
    <details>
      <summary>Add copies or files</summary>
      <div className="form-grid">
        <Field label="Copy to (CC), everyone sees them">
          <input
            value={value.cc}
            placeholder="colleague@yourbusiness.com"
            onChange={(e) => {
              onChange({ ...value, cc: e.target.value });
            }}
          />
        </Field>
        <Field label="Hidden copy to (BCC), nobody sees them">
          <input
            value={value.bcc}
            placeholder="Separate addresses with a comma"
            onChange={(e) => {
              onChange({ ...value, bcc: e.target.value });
            }}
          />
        </Field>
        {(files.data ?? []).map((f) => (
          <label key={f.id} className="check">
            <input
              type="checkbox"
              checked={value.fileIds.includes(f.id)}
              onChange={(e) => {
                onChange({
                  ...value,
                  fileIds: e.target.checked
                    ? [...value.fileIds, f.id]
                    : value.fileIds.filter((id) => id !== f.id),
                });
              }}
            />
            Attach {f.name} ({size(f.sizeBytes)})
          </label>
        ))}
        {can('attachFile') ? (
          <PickFile
            label="Attach a new file (kept in this person's files too)"
            maxMb={10}
            busy={action.busy}
            onPick={(file) =>
              action.run(async () => {
                const saved = await call<{ id: string }>('attachFile', {
                  recordType: 'contact',
                  recordId: contactId,
                  ...file,
                });
                onChange({ ...value, fileIds: [...value.fileIds, saved.id] });
                files.reload();
                onFile?.();
              })
            }
            onProblem={action.setError}
          />
        ) : null}
        <p className="muted small">
          Files can be 15 MB together. Opens and clicks are only counted for the person themselves,
          never for people who got a copy.
        </p>
        <ErrorNote error={action.error ?? files.error} />
      </div>
    </details>
  );
}

function PickFile({
  label,
  maxMb,
  busy,
  onPick,
  onProblem,
}: {
  label: string;
  maxMb: number;
  busy: boolean;
  onPick: (file: { name: string; data: string }) => Promise<unknown>;
  onProblem: (text: string) => void;
}) {
  return (
    <Field label={label}>
      <input
        type="file"
        disabled={busy}
        onChange={(e) => {
          const input = e.currentTarget;
          const chosen = input.files?.[0];
          if (chosen === undefined) return;
          if (chosen.size > maxMb * 1024 * 1024) {
            onProblem(`"${chosen.name}" is larger than ${String(maxMb)} MB. Pick a smaller file.`);
            input.value = '';
            return;
          }
          void base64(chosen)
            .then((data) => onPick({ name: chosen.name, data }))
            .catch((error: unknown) => {
              onProblem(error instanceof Error ? error.message : String(error));
            })
            .finally(() => {
              input.value = '';
            });
        }}
      />
    </Field>
  );
}

/** Files that go with every send of a saved email. */
export function TemplateFilesCard({
  templateId,
  marketing,
  can,
  onChange,
}: {
  templateId: string;
  marketing: boolean;
  can: Can;
  onChange: () => void;
}) {
  const files = useLoad<{ id: string; name: string; sizeBytes: number }[]>('templateFiles', {
    templateId,
  });
  const action = useAction();
  const done = (ok: boolean) => {
    if (!ok) return;
    files.reload();
    onChange();
  };
  return (
    <Card title="Files with this email">
      {files.data?.length === 0 ? <Empty>No files. The email is sent on its own.</Empty> : null}
      <ul className="list">
        {(files.data ?? []).map((f) => (
          <li key={f.id}>
            {f.name} <span className="muted small">{size(f.sizeBytes)}</span>{' '}
            {can('removeTemplateFile') ? (
              <button
                type="button"
                className="link"
                aria-label={`Remove file ${f.name}`}
                onClick={() =>
                  void action.run(() => call('removeTemplateFile', { id: f.id })).then(done)
                }
              >
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {can('addTemplateFile') ? (
        <PickFile
          label="Add a file (5 MB together)"
          maxMb={5}
          busy={action.busy}
          onPick={(file) =>
            action.run(() => call('addTemplateFile', { templateId, ...file })).then(done)
          }
          onProblem={action.setError}
        />
      ) : null}
      {marketing ? (
        <p className="muted small">
          Everyone who gets this email gets the files. Emails with files land in spam more often, so
          for a big list a link in the email works better.
        </p>
      ) : null}
      <ErrorNote error={action.error ?? files.error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Your signature

export function SignatureCard() {
  const saved = useLoad<{ text: string }>('signature');
  const [draft, setDraft] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  if (saved.error !== null) return <ErrorNote error={saved.error} />;
  if (saved.data === null) return <Loading what="your signature" />;
  return (
    <Card title="Your email signature">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => call('saveSignature', { text: draft ?? saved.data?.text })).then(setDone);
        }}
      >
        <Field label="Shown under emails you send to one person, and your ticket answers">
          <textarea
            rows={4}
            maxLength={2000}
            placeholder={'**Your name**\nYour job\n+1 415 555 0100'}
            value={draft ?? saved.data.text}
            onChange={(e) => {
              setDraft(e.target.value);
              setDone(false);
            }}
          />
        </Field>
        <p className="muted small">
          Put ** around words to make them bold. Marketing emails and automations don&apos;t get a
          signature. Leave it empty for none.
        </p>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy || draft === null}>
            Save signature
          </button>
          {done ? <span role="status">Saved.</span> : null}
        </div>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- Sender check

interface SenderCheck {
  email: string;
  domain: string;
  sharedDomain: boolean;
  findings: {
    key: string;
    title: string;
    state: 'good' | 'fix' | 'unsure';
    says: string;
    next: string | null;
    add: { name: string; value: string } | null;
    found: string | null;
  }[];
}

const STATES = {
  good: { text: 'Good', tone: 'good' },
  fix: { text: 'Needs fixing', tone: 'bad' },
  unsure: { text: 'Not sure', tone: 'warn' },
};

export function SenderCheckCard() {
  const [result, setResult] = useState<SenderCheck | null>(null);
  const [selector, setSelector] = useState('');
  const { busy, error, run } = useAction();
  const check = () =>
    run(async () => {
      setResult(
        await call('checkSender', selector.trim() === '' ? {} : { selector: selector.trim() }),
      );
    });
  return (
    <Card title="Will your emails be trusted?">
      <p className="muted">
        Other mail servers look up your domain name to see whether an email is really from you. If
        something is missing there, your emails can land in spam. SAM only looks; it changes
        nothing.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void check();
        }}
      >
        {result === null || result.sharedDomain ? null : (
          <input
            aria-label="DKIM key name (selector)"
            placeholder="DKIM key name, if you know it"
            value={selector}
            onChange={(e) => {
              setSelector(e.target.value);
            }}
          />
        )}
        <button type="submit" disabled={busy}>
          {busy ? 'Looking…' : result === null ? 'Check my domain' : 'Check my domain again'}
        </button>
      </form>
      <ErrorNote error={error} />
      {result === null ? null : result.sharedDomain ? (
        <p role="status">
          You send from {result.email}. {result.domain} looks after this for you, so there is
          nothing to set up. An address at your own domain name looks more professional and is
          trusted more for marketing.
        </p>
      ) : (
        <ul className="list" aria-label={`Results for ${result.domain}`}>
          {result.findings.map((f) => (
            <li key={f.key}>
              <p>
                <strong>{f.title}</strong>{' '}
                <Badge tone={STATES[f.state].tone}>{STATES[f.state].text}</Badge>
              </p>
              <p>{f.says}</p>
              {f.next === null ? null : <p>{f.next}</p>}
              {f.add === null ? null : (
                <>
                  <CopyBox
                    label="Name (some providers want only the part before your domain, or @)"
                    value={f.add.name}
                  />
                  <CopyBox label="Value" value={f.add.value} />
                </>
              )}
              {f.found === null ? null : (
                <details>
                  <summary>What SAM found</summary>
                  <p className="pre small">{f.found}</p>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Checking addresses

interface FoundProblem {
  contactId: string;
  name: string;
  address: string;
  kind: 'format' | 'typo' | 'no_mail' | 'shared';
  says: string;
  suggestion: string | null;
}

const PROBLEMS = {
  no_mail: { text: "Won't arrive", tone: 'bad' },
  format: { text: 'Mistyped', tone: 'bad' },
  typo: { text: 'Probably mistyped', tone: 'warn' },
  shared: { text: 'Shared inbox', tone: 'plain' },
};

export function AddressCheckPage({ can }: { can: Can }) {
  const lists = useLoad<Segment[]>(can('segments') ? 'segments' : null);
  const [segmentId, setSegmentId] = useState('');
  const [result, setResult] = useState<{
    checked: number;
    unanswered: number;
    problems: FoundProblem[];
  } | null>(null);
  const { busy, error, run } = useAction();
  const fixed = (p: FoundProblem) => {
    setResult((r) => r && { ...r, problems: r.problems.filter((x) => x.address !== p.address) });
  };
  return (
    <>
      <Header title="Email check" />
      <ContactTabs current="email-check" can={can} />
      <Card title="Find addresses that won't work">
        <p className="muted">
          Do this before a big send: emails that bounce make other mail servers trust you less. SAM
          looks for typing mistakes and for domains that can&apos;t receive email. It never emails
          anyone to find out, so it can&apos;t tell whether one mailbox at a good domain exists.
        </p>
        <div className="row">
          <select
            aria-label="Who to check"
            value={segmentId}
            onChange={(e) => {
              setSegmentId(e.target.value);
              setResult(null);
            }}
          >
            <option value="">Everyone</option>
            {(lists.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setResult(await call('checkAddresses', segmentId === '' ? {} : { segmentId }));
              });
            }}
          >
            {busy ? 'Checking…' : 'Check addresses'}
          </button>
        </div>
        <ErrorNote error={error ?? lists.error} />
        {result === null ? null : (
          <>
            <p role="status">
              Checked {result.checked} {result.checked === 1 ? 'address' : 'addresses'}.{' '}
              {result.problems.length === 0
                ? 'Nothing left to look at.'
                : `${String(result.problems.length)} to look at.`}
              {result.unanswered === 0
                ? ''
                : ` SAM could not look up the domain of ${String(result.unanswered)}, so try those again later.`}
            </p>
            {result.problems.length === 0 ? null : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Person</th>
                    <th>Address</th>
                    <th>What SAM noticed</th>
                    <th>Suggestion</th>
                  </tr>
                </thead>
                <tbody>
                  {result.problems.map((p) => (
                    <tr key={p.address}>
                      <td>
                        <a href={`#/contacts/${p.contactId}`}>{p.name}</a>
                      </td>
                      <td>{p.address}</td>
                      <td>
                        <Badge tone={PROBLEMS[p.kind].tone}>{PROBLEMS[p.kind].text}</Badge> {p.says}
                      </td>
                      <td>
                        {p.suggestion === null || !can('correctAddress') ? (
                          (p.suggestion ?? '—')
                        ) : (
                          <ActionButton
                            label={`Use ${p.suggestion}`}
                            run={() =>
                              call('correctAddress', {
                                contactId: p.contactId,
                                from: p.address,
                                to: p.suggestion,
                              })
                            }
                            done={() => {
                              fixed(p);
                            }}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </Card>
    </>
  );
}

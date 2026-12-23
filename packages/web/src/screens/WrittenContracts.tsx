import { useRef, useState } from 'react';
import { call, day, when, type Page, type Quote } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  Header,
  Loading,
  go,
  useAction,
  useLoad,
} from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { ContactPicker } from './Marketing.js';
import { MoneyTabs } from './Money.js';
import { PdfButton } from './SalesDocs.js';
import { CheckSignedFile, SignatureCard } from './Signing.js';

type Can = (op: string) => boolean;

/** As core's WrittenContract. */
interface Section {
  title: string;
  body: string;
}
interface Clause extends Section {
  id: string;
}
interface Template {
  id: string;
  name: string;
  sections: Section[];
}
interface Texts {
  clauses: Clause[];
  templates: Template[];
  fields: { key: string; label: string }[];
}
interface Written {
  id: string;
  number: number;
  title: string;
  status: 'draft' | 'sent' | 'signed' | 'declined';
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  dealId: string | null;
  dealName: string | null;
  quoteId: string | null;
  quoteNumber: number | null;
  serviceContractId: string | null;
  serviceContractName: string | null;
  version: number;
  startsOn: string | null;
  endsOn: string | null;
  updatedAt: string;
}
interface Detail extends Written {
  sections: Section[];
  filled: { title: string; sections: Section[] };
  missing: string[];
  versions: {
    version: number;
    title: string;
    sections: Section[];
    byName: string | null;
    createdAt: string;
  }[];
}

const STATUS = {
  draft: { label: 'Draft', tone: 'plain' },
  sent: { label: 'Waiting for signature', tone: 'plain' },
  signed: { label: 'Signed', tone: 'good' },
  declined: { label: 'Declined', tone: 'bad' },
};
const label = (c: { number: number }) => `C-${String(c.number)}`;
const customer = (c: Written) =>
  [c.contactName, c.companyName].filter((x) => x !== null).join(', ') || 'No customer yet';

type Link = { contactId: string } | { dealId: string; contactId?: string } | { quoteId: string };

/** Starts a contract from a template or empty, for the record it is opened from. */
function StartContract({ link, texts }: { link: Record<string, string>; texts: Texts | null }) {
  const [templateId, setTemplateId] = useState('');
  return (
    <div className="row">
      <Field label="Start from">
        <select
          value={templateId}
          onChange={(e) => {
            setTemplateId(e.target.value);
          }}
        >
          <option value="">An empty contract</option>
          {texts?.templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </Field>
      <ActionButton
        label="Write a contract"
        primary
        run={async () => {
          const made = await call<{ id: string }>('createWrittenContract', {
            contract: {
              ...link,
              ...(templateId === '' ? { title: 'Contract' } : { templateId }),
            },
          });
          go(`/contracts-to-sign/${made.id}`);
        }}
      />
    </div>
  );
}

/** On a contact, deal or quote: its contracts, and a way to write one. */
export function WrittenContractsCard({ link, can }: { link: Link; can: Can }) {
  const about = 'dealId' in link ? { dealId: link.dealId } : link;
  const list = useLoad<Written[]>(can('writtenContracts') ? 'writtenContracts' : null, {
    ...about,
  });
  const may = can('createWrittenContract');
  const texts = useLoad<Texts>(may ? 'contractTexts' : null);
  if (!can('writtenContracts') || (!may && list.data?.length === 0)) return null;
  return (
    <Card title="Contracts to sign">
      <ErrorNote error={list.error} />
      <ul className="list">
        {list.data?.map((c) => (
          <li key={c.id}>
            <a href={`#/contracts-to-sign/${c.id}`}>
              {label(c)} {c.title}
            </a>{' '}
            <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
          </li>
        ))}
      </ul>
      {may ? <StartContract link={{ ...link }} texts={texts.data} /> : null}
    </Card>
  );
}

export function WrittenContracts({ can }: { can: Can }) {
  const list = useLoad<Written[]>('writtenContracts');
  const texts = useLoad<Texts>('contractTexts');
  const [contactId, setContactId] = useState('');
  return (
    <>
      <Header title="Contracts to sign" />
      <MoneyTabs current="contracts-to-sign" can={can} />
      <p className="muted">
        Write a contract with the customer’s details filled in for you, and send it to be signed
        online. SAM does not give legal advice: use words you or your lawyer trust. Support hours a
        customer has paid for are under <a href="#/contracts">Service contracts</a>.
      </p>
      {can('createWrittenContract') ? (
        <Card title="New contract">
          <div className="field">
            <span>Customer</span>
            <ContactPicker value={contactId} onChange={setContactId} label="Customer" />
          </div>
          <StartContract link={contactId === '' ? {} : { contactId }} texts={texts.data} />
        </Card>
      ) : null}
      <Card title="Contracts">
        <ErrorNote error={list.error} />
        {list.data === null ? (
          list.error === null ? (
            <Loading what="contracts" />
          ) : null
        ) : list.data.length === 0 ? (
          <Empty>No contracts yet.</Empty>
        ) : (
          <div className="sideways">
            <table className="table">
              <thead>
                <tr>
                  <th>Contract</th>
                  <th>Customer</th>
                  <th>Status</th>
                  <th>Ends</th>
                  <th>Changed</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <a href={`#/contracts-to-sign/${c.id}`}>
                        {label(c)} {c.title}
                      </a>
                    </td>
                    <td>{customer(c)}</td>
                    <td>
                      <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
                    </td>
                    <td>{day(c.endsOn)}</td>
                    <td>{when(c.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {texts.data === null ? (
        <ErrorNote error={texts.error} />
      ) : (
        <>
          <Library
            title="Templates"
            about="Whole contracts to start from. Fields such as the customer’s name fill in by themselves."
            empty="No templates yet."
            items={texts.data.templates.map((t) => ({
              id: t.id,
              name: t.name,
              sections: t.sections,
            }))}
            texts={texts.data}
            save={can('saveContractTemplate') ? 'saveContractTemplate' : null}
            remove={can('deleteContractTemplate') ? 'deleteContractTemplate' : null}
            changed={texts.reload}
          />
          <Library
            title="Clauses"
            about="Single pieces of text you use often, such as payment terms, to add to any contract."
            empty="No clauses yet."
            items={texts.data.clauses.map((c) => ({
              id: c.id,
              name: c.title,
              sections: [{ title: c.title, body: c.body }],
            }))}
            texts={texts.data}
            save={can('saveClause') ? 'saveClause' : null}
            remove={can('deleteClause') ? 'deleteClause' : null}
            changed={texts.reload}
          />
        </>
      )}
      {can('findSigned') ? <CheckSignedFile /> : null}
    </>
  );
}

/** The kept templates, or the kept clauses (a clause is one section with its own name). */
function Library({
  title,
  about,
  empty,
  items,
  texts,
  save,
  remove,
  changed,
}: {
  title: 'Templates' | 'Clauses';
  about: string;
  empty: string;
  items: Template[];
  texts: Texts;
  save: 'saveContractTemplate' | 'saveClause' | null;
  remove: string | null;
  changed: () => void;
}) {
  const one = title === 'Templates' ? 'template' : 'clause';
  const [open, setOpen] = useState<Template | null>(null);
  return (
    <Card
      title={title}
      actions={
        save === null ? undefined : (
          <button
            type="button"
            onClick={() => {
              setOpen({ id: '', name: '', sections: [{ title: '', body: '' }] });
            }}
          >
            New {one}
          </button>
        )
      }
    >
      <p className="muted">{about}</p>
      {open === null || save === null ? null : (
        <TextEditor
          key={open.id}
          name={save === 'saveClause' ? null : { label: 'Template name', value: open.name }}
          sections={open.sections}
          texts={texts}
          single={save === 'saveClause'}
          submit={`Save ${one}`}
          onCancel={() => {
            setOpen(null);
          }}
          onSave={async (name, sections) => {
            await call(save, {
              ...(open.id === '' ? {} : { id: open.id }),
              ...(save === 'saveClause'
                ? { clause: sections[0] }
                : { template: { name, sections } }),
            });
            setOpen(null);
            changed();
          }}
        />
      )}
      {items.length === 0 ? <Empty>{empty}</Empty> : null}
      <ul className="list">
        {items.map((t) => (
          <li key={t.id} className="row between">
            <span>{t.name}</span>
            <span className="row">
              {save === null ? null : (
                <button
                  type="button"
                  className="small"
                  aria-label={`Edit ${t.name}`}
                  onClick={() => {
                    setOpen(t);
                  }}
                >
                  Edit
                </button>
              )}
              {remove === null ? null : (
                <ActionButton
                  label={`Delete ${t.name}`}
                  confirm={`Delete this ${one}? Contracts already written keep their text.`}
                  run={() => call(remove, { id: t.id })}
                  done={changed}
                />
              )}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Sections of text, with fields to fill in and clauses to add. */
function TextEditor({
  name,
  sections: first,
  texts,
  single = false,
  submit,
  onSave,
  onCancel,
}: {
  name: { label: string; value: string } | null;
  sections: Section[];
  texts: Texts;
  /** Just one section: a clause. */
  single?: boolean;
  submit: string;
  onSave: (name: string, sections: Section[]) => Promise<void>;
  onCancel?: () => void;
}) {
  const [title, setTitle] = useState(name?.value ?? '');
  const [sections, setSections] = useState(first);
  const boxes = useRef<(HTMLTextAreaElement | null)[]>([]);
  /** The section last typed in: a field goes there. */
  const [last, setLast] = useState(0);
  const { busy, error, run } = useAction();
  const set = (i: number, change: Partial<Section>) => {
    setSections((old) => old.map((s, n) => (n === i ? { ...s, ...change } : s)));
  };
  const move = (i: number, by: number) => {
    const next = [...sections];
    const [it] = next.splice(i, 1);
    if (it !== undefined) next.splice(i + by, 0, it);
    setSections(next);
  };
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSave(title, sections));
      }}
    >
      {name === null ? null : (
        <div className="wide">
          <Field label={name.label}>
            <input
              required
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </Field>
        </div>
      )}
      {sections.map((s, i) => {
        const n = single ? '' : ` ${String(i + 1)}`;
        return (
          <div className="wide" key={String(i)}>
            <Field label={single ? 'Clause title' : `Heading${n}`}>
              <input
                required
                value={s.title}
                onChange={(e) => {
                  set(i, { title: e.target.value });
                }}
              />
            </Field>
            <Field label={`Text${n}`}>
              <textarea
                rows={5}
                required
                ref={(box) => {
                  boxes.current[i] = box;
                }}
                value={s.body}
                onFocus={() => {
                  setLast(i);
                }}
                onChange={(e) => {
                  set(i, { body: e.target.value });
                }}
              />
            </Field>
            {single ? null : (
              <div className="row">
                <button
                  type="button"
                  className="small"
                  disabled={i === 0}
                  aria-label={`Move section${n} up`}
                  onClick={() => {
                    move(i, -1);
                  }}
                >
                  Up
                </button>
                <button
                  type="button"
                  className="small"
                  disabled={i === sections.length - 1}
                  aria-label={`Move section${n} down`}
                  onClick={() => {
                    move(i, 1);
                  }}
                >
                  Down
                </button>
                <button
                  type="button"
                  className="small"
                  aria-label={`Remove section${n}`}
                  onClick={() => {
                    setSections(sections.filter((_, at) => at !== i));
                  }}
                >
                  Remove
                </button>
              </div>
            )}
          </div>
        );
      })}
      <Field label="Put in a field">
        <select
          value=""
          disabled={sections.length === 0}
          onChange={(e) => {
            const i = Math.min(last, sections.length - 1);
            const body = sections[i]?.body ?? '';
            const at = boxes.current[i]?.selectionStart ?? body.length;
            set(i, { body: `${body.slice(0, at)}{{${e.target.value}}}${body.slice(at)}` });
          }}
        >
          <option value="">Choose…</option>
          {texts.fields.map((f) => (
            <option key={f.key} value={f.key}>
              {f.label}
            </option>
          ))}
        </select>
      </Field>
      {single ? null : (
        <Field label="Add a clause">
          <select
            value=""
            onChange={(e) => {
              const c = texts.clauses.find((x) => x.id === e.target.value);
              if (c !== undefined) setSections([...sections, { title: c.title, body: c.body }]);
            }}
          >
            <option value="">{texts.clauses.length === 0 ? 'No clauses yet' : 'Choose…'}</option>
            {texts.clauses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        </Field>
      )}
      <ErrorNote error={error} />
      <div className="row">
        {single ? null : (
          <button
            type="button"
            onClick={() => {
              setSections([...sections, { title: '', body: '' }]);
            }}
          >
            Add section
          </button>
        )}
        <button type="submit" className="primary" disabled={busy}>
          {submit}
        </button>
        {onCancel === undefined ? null : (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

const LINKS = {
  contactId: null,
  companyId: null,
  dealId: null,
  quoteId: null,
  startsOn: null,
  endsOn: null,
};

/** Who and what the contract is about. A signed one can only be linked to a service contract. */
function Details({ c, changed }: { c: Detail; changed: () => void }) {
  const people = useCustomerFields();
  const deals = useLoad<Page<{ id: string; name: string }>>('deals', { limit: 500 });
  const quotes = useLoad<Quote[]>('quotes');
  const services = useLoad<{ id: string; name: string }[]>('contracts');
  const named = (items: { id: string; name: string }[] = []) =>
    items.map((i) => ({ value: i.id, label: i.name }));
  const service: FieldSpec = {
    key: 'serviceContractId',
    label: 'Service contract (support and renewal)',
    type: 'select',
    options: named(services.data ?? []),
  };
  const specs: FieldSpec[] =
    c.status === 'signed'
      ? [service]
      : [
          ...people,
          { key: 'dealId', label: 'Deal', type: 'select', options: named(deals.data?.items) },
          {
            key: 'quoteId',
            label: 'Quote',
            type: 'select',
            options: (quotes.data ?? []).map((q) => ({
              value: q.id,
              label: `Q-${String(q.number)} ${q.title}`,
            })),
          },
          service,
          { key: 'startsOn', label: 'Starts', type: 'date' },
          { key: 'endsOn', label: 'Ends', type: 'date' },
        ];
  return (
    <SpecForm
      specs={specs}
      initial={{
        contactId: c.contactId ?? '',
        companyId: c.companyId ?? '',
        dealId: c.dealId ?? '',
        quoteId: c.quoteId ?? '',
        serviceContractId: c.serviceContractId ?? '',
        startsOn: c.startsOn ?? '',
        endsOn: c.endsOn ?? '',
      }}
      submit="Save details"
      onSubmit={async (v) => {
        await call('updateWrittenContract', {
          id: c.id,
          patch: { ...(c.status === 'signed' ? {} : LINKS), serviceContractId: null, ...v },
        });
        changed();
      }}
    />
  );
}

export function WrittenContractPage({ id, can }: { id: string; can: Can }) {
  const one = useLoad<Detail>('writtenContract', { id });
  const texts = useLoad<Texts>('contractTexts');
  const [note, setNote] = useState<string | null>(null);
  const [editing, setEditing] = useState<Section[] | null>(null);
  const [old, setOld] = useState<number | null>(null);
  if (one.error !== null) return <ErrorNote error={one.error} />;
  if (one.data === null) return <Loading what="contract" />;
  const c = one.data;
  const may = can('updateWrittenContract');
  const changed = (text: string) => {
    setNote(text);
    setEditing(null);
    one.reload();
  };
  const shown = c.versions.find((v) => v.version === old);
  /** An earlier text with its fields by the names people know: [Customer: name]. */
  const named = (s: Section): Section => ({
    title: s.title,
    body: (texts.data?.fields ?? []).reduce(
      (text, f) => text.replaceAll(`{{${f.key}}}`, `[${f.label}]`),
      s.body,
    ),
  });
  return (
    <>
      <Header title={`${label(c)} ${c.title}`}>
        <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
      </Header>
      <MoneyTabs current="contracts-to-sign" can={can} />
      <p>
        <a href="#/contracts-to-sign">← All contracts</a>
        {c.contactId === null ? null : (
          <>
            {' · '}
            <a href={`#/contacts/${c.contactId}`}>{c.contactName ?? 'Customer'}</a>
          </>
        )}
        {c.dealId === null ? null : (
          <>
            {' · '}
            <a href={`#/deals/${c.dealId}`}>{c.dealName ?? 'Deal'}</a>
          </>
        )}
        {c.quoteId === null ? null : (
          <>
            {' · '}
            <a href={`#/quotes/${c.quoteId}`}>Q-{c.quoteNumber}</a>
          </>
        )}
        {c.serviceContractId === null ? null : (
          <>
            {' · '}
            <a href="#/contracts">{c.serviceContractName ?? 'Service contract'}</a>
          </>
        )}
      </p>
      {note === null ? null : (
        <p className="good" role="status">
          {note}
        </p>
      )}
      <div className="row add-row">
        <PdfButton op="writtenContractPdf" id={id} name={label(c)} />
        {c.status !== 'signed' && c.status !== 'sent' && can('deleteWrittenContract') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete ${label(c)}?`}
            run={() => call('deleteWrittenContract', { id })}
            done={() => {
              go('/contracts-to-sign');
            }}
          />
        ) : null}
      </div>
      <Card
        title={`Text (version ${String(c.version)})`}
        actions={
          may && c.status !== 'signed' && editing === null && texts.data !== null ? (
            <button
              type="button"
              onClick={() => {
                setEditing(c.sections.length === 0 ? [{ title: '', body: '' }] : c.sections);
              }}
            >
              Edit text
            </button>
          ) : undefined
        }
      >
        {c.missing.length === 0 ? null : (
          <p className="warn">
            Nothing to fill in yet for: {c.missing.join(', ')}. Choose it under Details, or take the
            field out.
          </p>
        )}
        {editing !== null && texts.data !== null ? (
          <>
            {c.status === 'sent' ? (
              <p className="warn">
                This was sent to be signed. Changing it takes that back, and you send it again.
              </p>
            ) : null}
            <TextEditor
              name={{ label: 'Contract title', value: c.title }}
              sections={editing}
              texts={texts.data}
              submit="Save text"
              onCancel={() => {
                setEditing(null);
              }}
              onSave={async (title, sections) => {
                await call('updateWrittenContract', { id, patch: { title, sections } });
                changed('Saved as a new version.');
              }}
            />
          </>
        ) : c.filled.sections.length === 0 ? (
          <Empty>Nothing written yet.</Empty>
        ) : (
          <Words sections={c.filled.sections} />
        )}
      </Card>
      <SignatureCard
        key={`${c.status} ${String(c.version)}`}
        of={{ writtenContractId: id }}
        open={c.status !== 'signed'}
        blocked={
          c.contactId === null
            ? 'Choose the person who signs under Details first.'
            : c.sections.length === 0
              ? 'Write the text first.'
              : c.missing.length > 0
                ? 'Fill in the missing details first.'
                : null
        }
        can={can}
        changed={changed}
      />
      {may ? (
        <Card title="Details">
          <Details
            key={c.updatedAt}
            c={c}
            changed={() => {
              changed('Details saved.');
            }}
          />
        </Card>
      ) : null}
      {c.versions.length < 2 ? null : (
        <Card title="Earlier versions">
          <ul className="list">
            {c.versions.map((v) => (
              <li key={v.version}>
                Version {v.version}, {when(v.createdAt)}
                {v.byName === null ? '' : ` by ${v.byName}`}{' '}
                <button
                  type="button"
                  className="small"
                  aria-expanded={old === v.version}
                  onClick={() => {
                    setOld(old === v.version ? null : v.version);
                  }}
                >
                  {old === v.version ? 'Hide' : `Show version ${String(v.version)}`}
                </button>
              </li>
            ))}
          </ul>
          {shown === undefined ? null : (
            <>
              <Words sections={shown.sections.map(named)} />
              {may && c.status !== 'signed' && shown.version !== c.version ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditing(shown.sections);
                  }}
                >
                  Use this text again
                </button>
              ) : null}
            </>
          )}
        </Card>
      )}
      {can('saveContractTemplate') && c.sections.length > 0 ? (
        <ActionButton
          label="Keep as a template"
          run={() =>
            call('saveContractTemplate', { template: { name: c.title, sections: c.sections } })
          }
          done={() => {
            setNote('Kept as a template.');
          }}
        />
      ) : null}
    </>
  );
}

const Words = ({ sections }: { sections: Section[] }) => (
  <>
    {sections.map((s, i) => (
      <section key={String(i)}>
        {s.title === '' ? null : <h3>{s.title}</h3>}
        <p className="pre">{s.body}</p>
      </section>
    ))}
  </>
);

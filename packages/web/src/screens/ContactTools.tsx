import { NearbyCard } from './CustomerMap.js';
import { CompanyFactsCard, CompanyWatchCard, OnWebsiteCard } from './CompanyFacts.js';
import type { LinkKind } from './PeopleLinks.js';
import { useRef, useState, type ReactNode } from 'react';
import {
  call,
  day,
  downloadExport,
  moneyByCurrency,
  personName,
  when,
  type Contact,
  type Page,
  type PriceList,
} from '../api.js';
import { say } from '../language.js';
import { ActionButton, DATE_RANGES, SpecForm, Tabs, opt, type FieldSpec } from '../kit.js';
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
import {
  COMPANY_FIELDS,
  CONTACT_FIELDS,
  Calculated,
  customInitial,
  customSpecs,
  recordPatch,
  type CustomField,
} from '../recordFields.js';
import { EntryRulesCard } from './EntryRules.js';
import { PersonalDetailsCard } from './EmailTools.js';
import { FieldEditor } from './FieldTools.js';
import { DuplicateGroups } from './MergeMany.js';
import { FilesCard, HistoryCard, OwnFields } from './RecordCards.js';
import { ContractsCard } from './Contracts.js';
import { StatementCard } from './MoneyExtras.js';
import { EquipmentCard } from './Equipment.js';
import { HealthCard } from './Health.js';
import { ProjectsCard } from './Projects.js';
import { CustomerValueCard } from './WorkReports.js';
import { SimilarPeopleCard } from './MarketingExtras.js';
import { ContactPicker } from './Marketing.js';
import { CallNotesCard } from './CallNotes.js';
import { AdConsentLine } from './Social.js';
import { STAGES, stageText } from '../stages.js';
import { OwnerSelect, useTeam } from '../owners.js';
import { AiBadge, BulkLabels, LabelChips, LabelFilter, RecordLabels } from '../care.js';
import { saveRecord } from '../saveRecord.js';
import { OthersOn } from '../others.js';

type Can = (op: string) => boolean;

export function ContactTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'contacts', label: 'People' },
        { path: 'companies', label: 'Companies', show: can('companies') },
        { path: 'new-business', label: 'Find new business', show: can('findBusiness') },
        { path: 'lists', label: 'Lists', show: can('segments') },
        { path: 'import', label: 'Import', show: can('importContacts') },
        { path: 'move-in', label: 'Move in', show: can('moves') },
        { path: 'duplicates', label: 'Duplicates', show: can('duplicates') },
        { path: 'quality', label: 'Data quality', show: can('dataQuality') },
        { path: 'email-check', label: 'Email check', show: can('checkAddresses') },
        { path: 'fields', label: 'Fields', show: can('defineCustomField') },
        { path: 'calls', label: 'Calls', show: can('missedCalls') },
        { path: 'call-notes', label: 'Call notes', show: can('callNotes') },
        { path: 'scripts', label: 'Call scripts', show: can('playbooks') },
        { path: 'health', label: 'Customer health', show: can('customersHealth') },
        { path: 'map', label: 'Map', show: can('customerMap') },
        { path: 'restore', label: 'Bring back', show: can('restoreRecords') },
      ].map((tab) => ({ ...tab, label: say(tab.label) }))}
    />
  );
}

interface Company {
  id: string;
  name: string;
  domain: string | null;
  industry: string | null;
  ownerId: string | null;
  parentId: string | null;
  country: string | null;
  region: string | null;
  postcode: string | null;
  employees: number | null;
  priceListId: string | null;
  custom?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  labels?: string[];
  madeByAi?: string | null;
  /** Live totals (the companies list and page include them). */
  totals?: CompanyTotals;
}

/** core's CompanyTotals. */
interface CompanyTotals {
  contacts: number;
  openDealCents: Record<string, number>;
  wonCents: Record<string, number>;
  openTickets: number;
  lastActivityAt: string | null;
}

interface TimelineEvent {
  id: string;
  type: string;
  occurredAt: string;
  summary?: string;
  properties?: Record<string, unknown>;
}

// ---------------------------------------------------------------- Companies

export function Companies({ can }: { can: Can }) {
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const list = useLoad<Page<Company>>('companies', {
    limit: 100,
    ...(label === '' ? {} : { label }),
    ...(search.trim() === '' ? {} : { search: search.trim() }),
  });
  return (
    <>
      <Header title="Companies">
        {can('exportCsv') ? (
          <ActionButton label="Export" run={() => downloadExport('companies')} />
        ) : null}
        <input
          type="search"
          aria-label="Search companies"
          placeholder="Search name or domain"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        <LabelFilter type="company" value={label} onChange={setLabel} version={list.data} />
        {can('createCompany') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New company
          </button>
        ) : null}
      </Header>
      <ContactTabs current="companies" can={can} />
      {adding ? (
        <Card title="New company">
          <CompanyForm
            submit="Add company"
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (company) => {
              const made = await call<Company>('createCompany', { company });
              go(`/companies/${made.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {picked.length > 0 ? (
        <Card title={`${String(picked.length)} picked`}>
          <BulkLabels type="company" ids={picked} done={list.reload} />
        </Card>
      ) : null}
      {list.data === null ? (
        <Loading what="companies" />
      ) : list.data.items.length === 0 ? (
        <Empty>
          {label === '' && search.trim() === ''
            ? 'No companies yet. SAM also adds them from work email addresses.'
            : 'No companies match.'}
        </Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {can('changeLabels') ? (
                <th>
                  <input
                    type="checkbox"
                    aria-label="Pick every company shown"
                    checked={picked.length > 0 && picked.length === list.data.items.length}
                    onChange={(e) => {
                      setPicked(e.target.checked ? (list.data?.items ?? []).map((c) => c.id) : []);
                    }}
                  />
                </th>
              ) : null}
              <th>Name</th>
              <th>Domain</th>
              <th>Industry</th>
              <th>People</th>
              <th>Open deals</th>
              <th>Won</th>
              <th>Open tickets</th>
              <th>Last activity</th>
              <th>Added</th>
            </tr>
          </thead>
          <tbody>
            {list.data.items.map((c) => (
              <tr key={c.id}>
                {can('changeLabels') ? (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Pick ${c.name}`}
                      checked={picked.includes(c.id)}
                      onChange={(e) => {
                        setPicked(
                          e.target.checked ? [...picked, c.id] : picked.filter((x) => x !== c.id),
                        );
                      }}
                    />
                  </td>
                ) : null}
                <td>
                  <span className="row">
                    <a href={`#/companies/${c.id}`}>{c.name}</a>
                    <AiBadge by={c.madeByAi} />
                    <LabelChips labels={c.labels} />
                  </span>
                </td>
                <td>{c.domain ?? '—'}</td>
                <td>{c.industry ?? '—'}</td>
                <td>{c.totals?.contacts ?? '—'}</td>
                <td>{moneyByCurrency(c.totals?.openDealCents ?? {})}</td>
                <td>{moneyByCurrency(c.totals?.wonCents ?? {})}</td>
                <td>{c.totals?.openTickets ?? '—'}</td>
                <td>{day(c.totals?.lastActivityAt ?? null)}</td>
                <td>{day(c.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The details of a company, new or changed, with its price list and own fields. */
function CompanyForm({
  company,
  submit,
  onSave,
  onCancel,
}: {
  company?: Company;
  submit: string;
  onSave: (values: Record<string, unknown>) => Promise<void>;
  onCancel: () => void;
}) {
  const custom = useLoad<CustomField[]>('customFields', { objectType: 'company' });
  const lists = useLoad<PriceList[]>('priceLists');
  if (custom.data === null || lists.data === null) {
    const error = custom.error ?? lists.error;
    return error === null ? <Loading what="fields" /> : <ErrorNote error={error} />;
  }
  const specs: FieldSpec[] = [
    ...COMPANY_FIELDS,
    {
      key: 'priceListId',
      label: 'Price list',
      type: 'select',
      options: lists.data.map((l) => ({ value: l.id, label: l.name })),
    },
    ...customSpecs(custom.data),
  ];
  const initial = customInitial(custom.data, company?.custom);
  for (const s of specs) {
    const v = (company as unknown as Record<string, unknown> | undefined)?.[s.key];
    if (typeof v === 'string' || typeof v === 'number') initial[s.key] = String(v);
  }
  return (
    <SpecForm
      specs={specs}
      initial={initial}
      submit={submit}
      onCancel={onCancel}
      onSubmit={(values) => onSave(recordPatch(specs, values))}
    >
      <Calculated fields={custom.data} custom={company?.custom} />
    </SpecForm>
  );
}

export function CompanyPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    company: Company;
    parent: Company | null;
    branches: Company[];
    contacts: Contact[];
    timeline: { items: TimelineEvent[] };
    totals: CompanyTotals;
  }>('company', { id });
  const [editing, setEditing] = useState(false);
  const priceLists = useLoad<PriceList[]>('priceLists');
  const team = useTeam();
  const owning = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="company" />;
  const { company: c, parent, branches, contacts, timeline, totals } = data.data;
  return (
    <>
      <Header title={c.name}>
        <AiBadge by={c.madeByAi} full />
        <OwnerSelect
          team={team}
          value={c.ownerId}
          disabled={!can('updateCompany')}
          onChange={(ownerId) => {
            void owning
              .run(() => call('updateCompany', { id, patch: { ownerId } }))
              .then(data.reload);
          }}
        />
        {can('updateCompany') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('archiveCompany') ? (
          <ActionButton
            label={c.archivedAt === null ? 'Archive' : 'Restore'}
            run={() => call('archiveCompany', { id, archived: c.archivedAt === null })}
            done={data.reload}
          />
        ) : null}
      </Header>
      <OthersOn kind="company" id={id} writing={editing} />
      <ErrorNote error={owning.error} />
      <RecordLabels type="company" id={id} labels={c.labels} can={can} saved={data.reload} />
      <p>
        <a href="#/companies">← All companies</a>
        {c.archivedAt === null ? null : <Badge tone="warn">Archived</Badge>}
      </p>
      {editing ? (
        <Card title="Edit company">
          <CompanyForm
            company={c}
            submit="Save company"
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await saveRecord('updateCompany', id, patch, c);
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title="Details">
          <dl className="details">
            <dt>Domain</dt>
            <dd>{c.domain ?? '—'}</dd>
            <dt>Industry</dt>
            <dd>{c.industry ?? '—'}</dd>
            <dt>Part of</dt>
            <dd>
              {parent === null ? '—' : <a href={`#/companies/${parent.id}`}>{parent.name}</a>}
            </dd>
            <dt>Place</dt>
            <dd>{[c.postcode, c.region, c.country].filter((x) => x !== null).join(', ') || '—'}</dd>
            <dt>Number of people</dt>
            <dd>{c.employees ?? '—'}</dd>
            <dt>Prices</dt>
            <dd>
              {c.priceListId === null
                ? 'Normal prices'
                : (priceLists.data?.find((l) => l.id === c.priceListId)?.name ?? 'Own price list')}
            </dd>
            <OwnFields objectType="company" custom={c.custom} />
            <dt>Added</dt>
            <dd>{day(c.createdAt)}</dd>
          </dl>
          {can('updateCompany') ? <ParentPicker company={c} done={data.reload} /> : null}
        </Card>
      )}
      <Card title="Totals">
        <dl className="details">
          <dt>People</dt>
          <dd>{totals.contacts}</dd>
          <dt>Open deals</dt>
          <dd>{moneyByCurrency(totals.openDealCents)}</dd>
          <dt>Won</dt>
          <dd>{moneyByCurrency(totals.wonCents)}</dd>
          <dt>Open tickets</dt>
          <dd>{totals.openTickets}</dd>
          <dt>Last activity</dt>
          <dd>{day(totals.lastActivityAt)}</dd>
        </dl>
      </Card>
      {branches.length === 0 ? null : (
        <Card title={`Branches (${String(branches.length)})`}>
          <ul className="plain">
            {branches.map((b) => (
              <li key={b.id}>
                <a href={`#/companies/${b.id}`}>{b.name}</a>{' '}
                <span className="muted">{b.domain ?? ''}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card title={`People (${String(contacts.length)})`}>
        {contacts.length === 0 ? (
          <Empty>Nobody at this company yet.</Empty>
        ) : (
          <ul className="plain">
            {contacts.map((p) => (
              <li key={p.id}>
                <a href={`#/contacts/${p.id}`}>{personName(p)}</a>{' '}
                <span className="muted">{p.email ?? ''}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {can('companyFacts') ? (
        <CompanyFactsCard id={id} can={can} version={c.updatedAt} changed={data.reload} />
      ) : null}
      {can('companyWatch') ? <CompanyWatchCard id={id} can={can} version={c.updatedAt} /> : null}
      {can('companiesOnWebsite') ? <OnWebsiteCard companyId={id} /> : null}
      <HealthCard type="company" id={id} can={can} />
      <CustomerValueCard type="company" id={id} />
      <StatementCard of={{ companyId: id }} people={contacts} can={can} />
      <ContractsCard link={{ companyId: id }} can={can} />
      <ProjectsCard link={{ companyId: id }} can={can} />
      <EquipmentCard companyId={id} can={can} />
      <NearbyCard type="company" id={id} can={can} />
      <CallNotesCard type="company" id={id} can={can} changed={data.reload} />
      <FilesCard recordType="company" recordId={id} can={can} />
      {can('history') ? (
        <HistoryCard
          recordType="company"
          recordId={id}
          version={c.updatedAt}
          can={can}
          undone={data.reload}
        />
      ) : null}
      <Card title="Timeline">
        {timeline.items.length === 0 ? (
          <Empty>Nothing has happened yet.</Empty>
        ) : (
          <ul className="plain">
            {timeline.items.map((e) => (
              <li key={e.id}>
                <span className="muted">{when(e.occurredAt)}</span>{' '}
                {typeof e.properties?.says === 'string' ? e.properties.says : (e.summary ?? e.type)}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

/** Choose the company this one belongs to, by searching for it. */
function ParentPicker({ company, done }: { company: Company; done: () => void }) {
  const [search, setSearch] = useState('');
  const found = useLoad<Page<Company>>(search.trim().length < 2 ? null : 'companies', {
    limit: 10,
    search: search.trim(),
  });
  const action = useAction();
  const set = (parentId: string | null) => {
    void action
      .run(() => call('updateCompany', { id: company.id, patch: { parentId } }))
      .then((ok) => {
        if (ok) {
          setSearch('');
          done();
        }
      });
  };
  return (
    <div className="row">
      <input
        type="search"
        aria-label="Part of which company"
        placeholder="Part of a group? Search for it"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
      />
      {(found.data?.items ?? [])
        .filter((x) => x.id !== company.id)
        .map((x) => (
          <button
            key={x.id}
            type="button"
            onClick={() => {
              set(x.id);
            }}
          >
            {x.name}
          </button>
        ))}
      {company.parentId === null ? null : (
        <button
          type="button"
          onClick={() => {
            set(null);
          }}
        >
          Not part of a group
        </button>
      )}
      <ErrorNote error={action.error} />
    </div>
  );
}

// ---------------------------------------------------------------- Lists (segments)

export interface Segment {
  id: string;
  name: string;
  filter: unknown;
  size?: number;
  updatedAt: string;
}

/** True for a list whose people are picked by hand instead of by rules. */
export function isHandPicked(s: Segment): boolean {
  return (s.filter as { inList?: string }).inList === s.id;
}

type Kind = 'text' | 'enum' | 'number' | 'datetime' | 'boolean' | 'date' | 'label' | 'link';

const BUILT_IN_FIELDS: { field: string; label: string; kind: Kind; values?: string[] }[] = [
  { field: 'lifecycleStage', label: 'Stage', kind: 'enum', values: STAGES },
  { field: 'email', label: 'Email', kind: 'text' },
  { field: 'firstName', label: 'First name', kind: 'text' },
  { field: 'lastName', label: 'Last name', kind: 'text' },
  { field: 'phone', label: 'Phone', kind: 'text' },
  { field: 'source', label: 'Source', kind: 'text' },
  { field: 'labels', label: 'Label', kind: 'label' },
  { field: 'score', label: 'Lead score', kind: 'number' },
  { field: 'company.name', label: 'Company name', kind: 'text' },
  { field: 'company.industry', label: 'Company industry', kind: 'text' },
  { field: 'createdAt', label: 'Added', kind: 'datetime' },
  { field: 'updatedAt', label: 'Last changed', kind: 'datetime' },
];

const OPS: Record<Kind, { op: string; label: string; noValue?: boolean }[]> = {
  text: [
    { op: 'eq', label: 'is' },
    { op: 'neq', label: 'is not' },
    { op: 'contains', label: 'contains' },
    { op: 'not_contains', label: 'does not contain' },
    { op: 'starts_with', label: 'starts with' },
    { op: 'ends_with', label: 'ends with' },
    { op: 'is_empty', label: 'is empty', noValue: true },
    { op: 'is_not_empty', label: 'is not empty', noValue: true },
  ],
  enum: [
    { op: 'eq', label: 'is' },
    { op: 'neq', label: 'is not' },
  ],
  number: [
    { op: 'gte', label: 'is at least' },
    { op: 'lte', label: 'is at most' },
    { op: 'gt', label: 'is more than' },
    { op: 'lt', label: 'is less than' },
    { op: 'eq', label: 'is' },
  ],
  datetime: [
    { op: 'within_last_days', label: 'in the last (days)' },
    { op: 'before', label: 'before' },
    { op: 'after', label: 'after' },
    { op: 'in_period', label: 'is in' },
  ],
  date: [
    { op: 'before', label: 'before' },
    { op: 'after', label: 'after' },
    { op: 'eq', label: 'is' },
    { op: 'in_period', label: 'is in' },
  ],
  boolean: [{ op: 'eq', label: 'is' }],
  label: [
    { op: 'eq', label: 'is on them' },
    { op: 'neq', label: 'is not on them' },
    { op: 'is_empty', label: 'none at all', noValue: true },
    { op: 'is_not_empty', label: 'any at all', noValue: true },
  ],
  link: [
    { op: 'eq', label: 'include' },
    { op: 'neq', label: 'do not include' },
    { op: 'is_empty', label: 'nobody at all', noValue: true },
    { op: 'is_not_empty', label: 'anybody at all', noValue: true },
  ],
};

/** Kinds that can be compared with each other (as in core's filters); others take a value only. */
const FAMILY: Partial<Record<Kind, string>> = {
  text: 'text',
  enum: 'text',
  number: 'number',
  datetime: 'date',
  date: 'date',
};
const COMPARES = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'before', 'after'];

interface Row {
  field: string;
  op: string;
  value: string;
  /** Compare with this field of the same person, instead of a value. */
  other?: string | undefined;
}

interface FieldInfo {
  field: string;
  label: string;
  kind: Kind;
  values?: string[];
}

function useFilterFields(): FieldInfo[] {
  const custom = useLoad<CustomField[]>('customFields', { objectType: 'contact' });
  const kinds = useLoad<LinkKind[]>('linkKinds');
  return [
    ...BUILT_IN_FIELDS,
    {
      field: 'links',
      label: 'Family and business links',
      kind: 'link',
      values: [...new Set((kinds.data ?? []).flatMap((k) => [k.fromLabel, k.toLabel]))],
    },
    ...(custom.data ?? []).map((f): FieldInfo => ({
      field: `custom.${f.key}`,
      label: f.label,
      kind: f.type === 'select' ? 'enum' : f.type,
      ...(f.type === 'select' ? { values: f.options } : {}),
      ...(f.type === 'boolean' ? { values: ['true', 'false'] } : {}),
    })),
  ];
}

function rowsToFilter(rows: Row[], fields: FieldInfo[], match: 'all' | 'any'): unknown {
  const conditions = rows.map((r) => {
    const info = fields.find((f) => f.field === r.field);
    const op = OPS[info?.kind ?? 'text'].find((o) => o.op === r.op);
    if (op?.noValue === true) return { field: r.field, op: r.op };
    if (r.other !== undefined) return { field: r.field, op: r.op, otherField: r.other };
    let value: unknown = r.value;
    if (info?.kind === 'number' || r.op === 'within_last_days') value = Number(r.value);
    if (info?.kind === 'boolean') value = r.value === 'true';
    if (info?.kind === 'datetime' && ['before', 'after'].includes(r.op) && r.value !== '') {
      value = new Date(r.value).toISOString();
    }
    return { field: r.field, op: r.op, value };
  });
  return { [match]: conditions };
}

function filterToRows(filter: unknown): { rows: Row[]; match: 'all' | 'any' } {
  const f = filter as { all?: unknown[]; any?: unknown[] };
  const list = (f.all ?? f.any ?? [filter]) as {
    field?: string;
    op?: string;
    value?: unknown;
    otherField?: string;
  }[];
  return {
    match: f.any === undefined ? 'all' : 'any',
    rows: list
      .filter((c) => typeof c.field === 'string')
      .map((c) => ({
        field: c.field ?? '',
        op: c.op ?? 'eq',
        other: c.otherField,
        value:
          c.value === undefined
            ? ''
            : typeof c.value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(c.value)
              ? c.value.slice(0, 10)
              : String(c.value as string | number | boolean),
      })),
  };
}

/** True when the picker rows can show this filter without losing anything. */
export function isSimpleFilter(filter: unknown): boolean {
  const f = filter as { all?: unknown; any?: unknown };
  const list = Array.isArray(f.all) ? f.all : Array.isArray(f.any) ? f.any : [filter];
  return (
    list.length > 0 &&
    list.every((c) => {
      const x = c as Record<string, unknown>;
      return (
        typeof x.field === 'string' &&
        typeof x.op === 'string' &&
        Object.keys(x).every((k) => ['field', 'op', 'value', 'otherField'].includes(k)) &&
        (x.value === undefined || typeof x.value !== 'object')
      );
    })
  );
}

/** "Stage is lead" rows joined by all/any, so nobody has to write filter code. */
export function FilterRules({
  initial,
  disabled = false,
  onChange,
}: {
  initial: unknown;
  disabled?: boolean;
  onChange: (filter: unknown) => void;
}) {
  const fields = useFilterFields();
  const start = filterToRows(initial);
  const [match, setMatch] = useState<'all' | 'any'>(start.match);
  const [rows, setRows] = useState<Row[]>(start.rows);
  const update = (nextRows: Row[], nextMatch = match) => {
    setRows(nextRows);
    setMatch(nextMatch);
    onChange(rowsToFilter(nextRows, fields, nextMatch));
  };
  const change = (i: number, patch: Partial<Row>) => {
    update(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  return (
    <fieldset className="filter-rules" disabled={disabled}>
      <p>
        People who match{' '}
        <select
          aria-label="Match"
          value={match}
          onChange={(e) => {
            update(rows, e.target.value as 'all' | 'any');
          }}
        >
          <option value="all">all</option>
          <option value="any">any</option>
        </select>{' '}
        of these:
      </p>
      {rows.map((r, i) => {
        const info = fields.find((f) => f.field === r.field) ?? BUILT_IN_FIELDS[0];
        const ops = OPS[info?.kind ?? 'text'];
        const op = ops.find((o) => o.op === r.op) ?? ops[0];
        const family = FAMILY[info?.kind ?? 'text'];
        const others =
          family === undefined || !COMPARES.includes(op?.op ?? '')
            ? []
            : fields.filter((f) => f.field !== r.field && FAMILY[f.kind] === family);
        return (
          <div className="row filter-row" key={i}>
            <select
              aria-label={`Field ${String(i + 1)}`}
              value={r.field}
              onChange={(e) => {
                const next = fields.find((f) => f.field === e.target.value);
                change(i, {
                  field: e.target.value,
                  op: OPS[next?.kind ?? 'text'][0]?.op ?? 'eq',
                  value: next?.values?.[0] ?? '',
                  other: undefined,
                });
              }}
            >
              {fields.map((f) => (
                <option key={f.field} value={f.field}>
                  {f.label}
                </option>
              ))}
            </select>
            <select
              aria-label={`Test ${String(i + 1)}`}
              value={op?.op}
              onChange={(e) => {
                const next = e.target.value;
                // A named period is not a date or a number of days, so neither carries over.
                const value =
                  next === 'in_period' ? 'this_month' : r.op === 'in_period' ? '' : r.value;
                change(i, {
                  op: next,
                  value,
                  other: COMPARES.includes(next) ? r.other : undefined,
                });
              }}
            >
              {ops.map((o) => (
                <option key={o.op} value={o.op}>
                  {o.label}
                </option>
              ))}
            </select>
            {others.length === 0 ? null : (
              <select
                aria-label={`Compare ${String(i + 1)} with`}
                value={r.other ?? ''}
                onChange={(e) => {
                  change(i, { other: e.target.value === '' ? undefined : e.target.value });
                }}
              >
                <option value="">this:</option>
                {others.map((f) => (
                  <option key={f.field} value={f.field}>
                    their “{f.label}”
                  </option>
                ))}
              </select>
            )}
            {op?.noValue === true || r.other !== undefined ? null : op?.op === 'in_period' ? (
              <select
                aria-label={`Value ${String(i + 1)}`}
                value={r.value}
                onChange={(e) => {
                  change(i, { value: e.target.value });
                }}
              >
                {Object.entries(DATE_RANGES).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label.toLowerCase()}
                  </option>
                ))}
              </select>
            ) : info?.values !== undefined ? (
              <select
                aria-label={`Value ${String(i + 1)}`}
                value={r.value}
                onChange={(e) => {
                  change(i, { value: e.target.value });
                }}
              >
                {info.values.map((v) => (
                  <option key={v} value={v}>
                    {stageText(v)}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label={`Value ${String(i + 1)}`}
                required
                placeholder="Type a value"
                type={
                  info?.kind === 'number' || op?.op === 'within_last_days'
                    ? 'number'
                    : info?.kind === 'datetime' || info?.kind === 'date'
                      ? 'date'
                      : 'text'
                }
                value={r.value}
                onChange={(e) => {
                  change(i, { value: e.target.value });
                }}
              />
            )}
            {rows.length > 1 ? (
              <button
                type="button"
                aria-label={`Remove rule ${String(i + 1)}`}
                onClick={() => {
                  update(rows.filter((_, j) => j !== i));
                }}
              >
                ✕
              </button>
            ) : null}
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => {
          update([...rows, { field: 'email', op: 'contains', value: '' }]);
        }}
      >
        Add a rule
      </button>
    </fieldset>
  );
}

/** A named list of people: picker rows plus a live count. */
export function FilterBuilder({
  initial,
  submit,
  onSubmit,
  onCancel,
  nameLabel = 'List name',
  children,
}: {
  initial?: { name: string; filter: unknown };
  submit: string;
  onSubmit: (name: string, filter: unknown) => Promise<unknown>;
  onCancel: () => void;
  nameLabel?: string;
  children?: ReactNode;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [filter, setFilter] = useState<unknown>(
    initial?.filter ?? { all: [{ field: 'lifecycleStage', op: 'eq', value: 'lead' }] },
  );
  const [preview, setPreview] = useState<{ count: number; sample: Contact[] } | null>(null);
  const { busy, error, run } = useAction();
  return (
    <form
      className="filter"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => onSubmit(name.trim(), filter));
      }}
    >
      <Field label={nameLabel}>
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      {children}
      {isSimpleFilter(filter) ? (
        <FilterRules
          initial={filter}
          onChange={(f) => {
            setPreview(null);
            setFilter(f);
          }}
        />
      ) : (
        <p className="muted">
          These rules are too detailed for the simple boxes, so they stay as they are.
        </p>
      )}
      <div className="row">
        <button
          type="button"
          onClick={() => {
            void run(async () => {
              setPreview(await call('previewFilter', { filter }));
            });
          }}
        >
          Preview
        </button>
      </div>
      {preview === null ? null : (
        <p role="status">
          {preview.count} {preview.count === 1 ? 'person matches' : 'people match'}
          {preview.sample.length > 0
            ? `: ${preview.sample.map((c) => personName(c)).join(', ')}${preview.count > preview.sample.length ? '…' : ''}`
            : '.'}
        </p>
      )}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {submit}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const LIST_NAME: FieldSpec[] = [{ key: 'name', label: 'List name', required: true }];

export function Lists({ can }: { can: Can }) {
  const list = useLoad<Segment[]>('segments');
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState(false);
  return (
    <>
      <Header title="Lists">
        {can('createHandPickedList') ? (
          <button
            type="button"
            onClick={() => {
              setPicking(true);
            }}
          >
            New hand-picked list
          </button>
        ) : null}
        {can('createSegment') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New list
          </button>
        ) : null}
      </Header>
      <ContactTabs current="lists" can={can} />
      <p className="muted">
        A list keeps itself up to date: anyone who matches its rules is in it, now and later.
        Automations can start when someone joins a list. In a hand-picked list, you choose each
        person yourself.
      </p>
      {picking ? (
        <Card title="New hand-picked list">
          <SpecForm
            specs={LIST_NAME}
            submit="Create list"
            onCancel={() => {
              setPicking(false);
            }}
            onSubmit={async (v) => {
              const s = await call<Segment>('createHandPickedList', v);
              go(`/lists/${s.id}`);
            }}
          />
        </Card>
      ) : null}
      {adding ? (
        <Card title="New list">
          <FilterBuilder
            submit="Save list"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (name, filter) => {
              const s = await call<Segment>('createSegment', { segment: { name, filter } });
              go(`/lists/${s.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="lists" />
      ) : list.data.length === 0 ? (
        <Empty>No lists yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>List</th>
              <th>People</th>
              <th>Changed</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((s) => (
              <tr key={s.id}>
                <td>
                  <a href={`#/lists/${s.id}`}>{s.name}</a>{' '}
                  {isHandPicked(s) ? <Badge>hand-picked</Badge> : null}
                </td>
                <td>{s.size ?? 0}</td>
                <td>{day(s.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {can('similarPeople') ? <SimilarPeopleCard lists={list.data ?? []} can={can} /> : null}
    </>
  );
}

export function ListPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ segment: Segment; members: Page<Contact> }>('segment', { id });
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState('');
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="list" />;
  const { segment, members } = data.data;
  const handPicked = isHandPicked(segment);
  return (
    <>
      <Header title={segment.name}>
        {can('exportCsv') ? (
          <ActionButton label="Export" run={() => downloadExport('contacts', id)} />
        ) : null}
        {can('updateSegment') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(true);
            }}
          >
            {handPicked ? 'Rename' : 'Edit rules'}
          </button>
        ) : null}
        {can('deleteSegment') ? (
          <ActionButton
            label="Delete list"
            confirm={`Delete the list "${segment.name}"? The people stay in SAM.`}
            run={() => call('deleteSegment', { id })}
            done={() => {
              go('/lists');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/lists">← All lists</a>
      </p>
      {editing ? (
        <Card title="Edit list">
          {handPicked ? (
            <SpecForm
              specs={LIST_NAME}
              initial={{ name: segment.name }}
              submit="Save list"
              onCancel={() => {
                setEditing(false);
              }}
              onSubmit={async (patch) => {
                await call('updateSegment', { id, patch });
                setEditing(false);
                data.reload();
              }}
            />
          ) : (
            <FilterBuilder
              initial={segment}
              submit="Save list"
              onCancel={() => {
                setEditing(false);
              }}
              onSubmit={async (name, filter) => {
                await call('updateSegment', { id, patch: { name, filter } });
                setEditing(false);
                data.reload();
              }}
            />
          )}
        </Card>
      ) : null}
      {handPicked && can('addToList') ? (
        <Card title="Add someone">
          <ContactPicker value={adding} onChange={setAdding} />
          {adding === '' ? null : (
            <ActionButton
              label="Add to list"
              primary
              run={() => call('addToList', { id, contactIds: [adding] })}
              done={() => {
                setAdding('');
                data.reload();
              }}
            />
          )}
          <p className="muted">
            To add many people at once, tick them under <a href="#/contacts">People</a>.
          </p>
        </Card>
      ) : null}
      <Card
        title={`People in this list (${String(members.items.length)}${members.nextCursor ? '+' : ''})`}
      >
        {members.items.length === 0 ? (
          <Empty>{handPicked ? 'Nobody is in this list yet.' : 'Nobody matches yet.'}</Empty>
        ) : (
          <table className="table">
            <tbody>
              {members.items.map((c) => (
                <tr key={c.id}>
                  <td>
                    <a href={`#/contacts/${c.id}`}>{personName(c)}</a>
                  </td>
                  <td>{c.email ?? '—'}</td>
                  <td>
                    <Badge>{stageText(c.lifecycleStage)}</Badge>
                  </td>
                  {handPicked && can('removeFromList') ? (
                    <td>
                      <ActionButton
                        label="Remove"
                        run={() => call('removeFromList', { id, contactIds: [c.id] })}
                        done={data.reload}
                      />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Import

type ImportKind = 'contacts' | 'companies' | 'deals';
const SKIP = { value: 'ignore', label: "Don't import" };
const OWNER = { value: 'owner', label: 'Owner (team member)' };
const PLACE = [
  { value: 'country', label: 'Country' },
  { value: 'region', label: 'Region' },
  { value: 'postcode', label: 'Postcode' },
  { value: 'latitude', label: 'Latitude (for the map)' },
  { value: 'longitude', label: 'Longitude (for the map)' },
];
const TARGETS: Record<ImportKind, { value: string; label: string }[]> = {
  contacts: [
    SKIP,
    { value: 'email', label: 'Email' },
    { value: 'firstName', label: 'First name' },
    { value: 'lastName', label: 'Last name' },
    { value: 'phone', label: 'Phone' },
    { value: 'lifecycleStage', label: 'Stage' },
    { value: 'source', label: 'Source' },
    { value: 'company', label: 'Company name' },
    { value: 'companyDomain', label: 'Company domain' },
    ...PLACE,
  ],
  companies: [
    SKIP,
    { value: 'name', label: 'Company name' },
    { value: 'domain', label: 'Website' },
    { value: 'industry', label: 'Industry' },
    { value: 'parent', label: 'Belongs to (company)' },
    ...PLACE,
    OWNER,
  ],
  deals: [
    SKIP,
    { value: 'name', label: 'Deal name' },
    { value: 'amount', label: 'Amount' },
    { value: 'currency', label: 'Currency' },
    { value: 'pipeline', label: 'Pipeline' },
    { value: 'stage', label: 'Stage' },
    { value: 'closeDate', label: 'Close date' },
    { value: 'contactEmail', label: 'Contact email' },
    { value: 'company', label: 'Company (name or website)' },
    OWNER,
  ],
};
const IMPORT_OPS: Record<ImportKind, string> = {
  contacts: 'importContacts',
  companies: 'importCompanies',
  deals: 'importDeals',
};
const ALREADY: Record<ImportKind, string | null> = {
  contacts: 'If someone is already in SAM (same email)',
  companies: 'If a company is already in SAM (same website or name)',
  deals: null,
};

interface ImportReport {
  rows: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  companiesCreated: number;
  dryRun: boolean;
  errors: { line: number; message: string }[];
}

export function Import({ can }: { can: Can }) {
  const [kind, setKind] = useState<ImportKind>('contacts');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<{
    headers: string[];
    mapping: Record<string, string>;
    rows: number;
    sample: string[][];
    customFields: string[];
  } | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'upsert' | 'create'>('upsert');
  const [report, setReport] = useState<ImportReport | null>(null);
  const { busy, error, run } = useAction();
  const targets = [
    ...TARGETS[kind],
    ...(preview?.customFields ?? []).map((k) => ({ value: `custom.${k}`, label: `Field: ${k}` })),
  ];
  const doImport = (dryRun: boolean) =>
    run(async () => {
      setReport(
        await call<ImportReport>(IMPORT_OPS[kind], {
          csv,
          options: { mapping, mode, dryRun, source: fileName || 'import' },
        }),
      );
    });
  const check = (text: string, what: ImportKind) =>
    run(async () => {
      const p = await call<NonNullable<typeof preview>>('importPreview', { csv: text, kind: what });
      setPreview(p);
      setMapping(p.mapping);
    });
  const already = ALREADY[kind];
  return (
    <>
      <Header title={`Import ${kind}`} />
      <ContactTabs current="import" can={can} />
      <Card title="1. Choose a spreadsheet (CSV)">
        <Field label="What are you importing?">
          <select
            value={kind}
            onChange={(e) => {
              const next = e.target.value as ImportKind;
              setKind(next);
              setReport(null);
              if (csv !== '') void check(csv, next);
            }}
          >
            <option value="contacts">Contacts</option>
            <option value="companies">Companies</option>
            <option value="deals">Deals</option>
          </select>
        </Field>
        <p className="muted">
          Save your spreadsheet as CSV (File &gt; Save As &gt; CSV). SAM matches columns like Email,
          First name and Company for you.
          {kind === 'deals'
            ? ' Pipelines, stages, contacts and companies must already be in SAM: rows that name ones SAM does not have are listed as problems.'
            : ''}
        </p>
        <input
          type="file"
          accept=".csv,text/csv,text/plain"
          aria-label="CSV file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file === undefined) return;
            setFileName(file.name);
            setReport(null);
            void file.text().then((text) => {
              setCsv(text);
              void check(text, kind);
            });
          }}
        />
      </Card>
      <ErrorNote error={error} />
      {preview === null ? null : (
        <Card title={`2. Check the columns (${String(preview.rows)} rows)`}>
          <table className="table">
            <thead>
              <tr>
                <th>Column</th>
                <th>Example</th>
                <th>Goes into</th>
              </tr>
            </thead>
            <tbody>
              {preview.headers.map((h, i) => (
                <tr key={h}>
                  <td>{h}</td>
                  <td className="muted">{preview.sample[0]?.[i] ?? ''}</td>
                  <td>
                    <select
                      aria-label={`Column ${h}`}
                      value={mapping[h] ?? 'ignore'}
                      onChange={(e) => {
                        setReport(null);
                        setMapping({ ...mapping, [h]: e.target.value });
                      }}
                    >
                      {targets.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {already === null ? null : (
            <Field label={already}>
              <select
                value={mode}
                onChange={(e) => {
                  setReport(null);
                  setMode(e.target.value as 'upsert' | 'create');
                }}
              >
                <option value="upsert">Update them</option>
                <option value="create">Skip them</option>
              </select>
            </Field>
          )}
          <div className="row">
            <button type="button" disabled={busy} onClick={() => void doImport(true)}>
              Check first
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void doImport(false)}
            >
              Import {preview.rows} rows
            </button>
          </div>
        </Card>
      )}
      {report === null ? null : (
        <Card title={report.dryRun ? 'Check result (nothing saved yet)' : 'Imported'}>
          <p role="status">
            {report.created} new, {report.updated} updated, {report.skipped} skipped,{' '}
            {report.failed} with problems
            {report.companiesCreated > 0
              ? `, ${String(report.companiesCreated)} new companies`
              : ''}
            .
          </p>
          {report.errors.length > 0 ? (
            <ul className="plain">
              {report.errors.slice(0, 50).map((e) => (
                <li key={e.line} className="error">
                  Line {e.line}: {e.message}
                </li>
              ))}
            </ul>
          ) : null}
          {report.dryRun ? null : <a href={`#/${kind}`}>See your {kind} →</a>}
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Duplicates

export function Duplicates({ can }: { can: Can }) {
  const groups = useLoad<{ reasons: string[]; contacts: Contact[] }[]>('duplicates');
  return (
    <>
      <Header title="Duplicates" />
      <ContactTabs current="duplicates" can={can} />
      <p className="muted">
        People who look like the same person (same email, phone or name at the same company).
        Merging moves everything from the others onto the one you keep.
      </p>
      <ErrorNote error={groups.error} />
      {groups.data === null ? (
        <Loading what="duplicates" />
      ) : (
        <DuplicateGroups
          type="contact"
          empty="No duplicates found."
          canMerge={can('mergeContacts')}
          reload={groups.reload}
          groups={groups.data.map((g) => ({
            why: g.reasons.join(', ').replaceAll('_', ' '),
            records: g.contacts.map((c) => ({
              id: c.id,
              name: personName(c),
              detail: `${[c.email, c.phone].filter((x) => x !== null).join(' ')} · added ${day(c.createdAt)}`,
            })),
          }))}
        />
      )}
      {can('companyDuplicates') ? <CompanyDuplicates can={can} /> : null}
    </>
  );
}

const COMPANY_MATCH: Record<string, string> = {
  same_domain: 'same website',
  same_name: 'same name',
};

/** Companies that look like the same business, merged into the one that is kept. */
function CompanyDuplicates({ can }: { can: Can }) {
  const groups = useLoad<{ reasons: string[]; companies: Company[] }[]>('companyDuplicates');
  return (
    <>
      <h2>Companies that look the same</h2>
      <p className="muted">
        Merging moves people, deals, tickets, tasks, notes and history onto the company you keep.
        The others are archived.
      </p>
      <ErrorNote error={groups.error} />
      {groups.data === null ? (
        <Loading what="company duplicates" />
      ) : (
        <DuplicateGroups
          type="company"
          empty="No duplicate companies found."
          canMerge={can('mergeCompanies')}
          reload={groups.reload}
          groups={groups.data.map((g) => ({
            why: g.reasons.map((r) => COMPANY_MATCH[r] ?? r).join(', '),
            records: g.companies.map((c) => ({
              id: c.id,
              name: c.name,
              detail: `${c.domain ?? ''} · added ${day(c.createdAt)}`,
            })),
          }))}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------- Custom fields

export function Fields({ can }: { can: Can }) {
  const [objectType, setObjectType] = useState('contact');
  const fields = useLoad<CustomField[]>('customFields', { objectType });
  const [formula, setFormula] = useState('');
  const [changing, setChanging] = useState<string | null>(null);
  const field = fields.data?.find((f) => f.id === changing);
  return (
    <>
      <Header title="Fields">
        <select
          aria-label="Record type"
          value={objectType}
          onChange={(e) => {
            setObjectType(e.target.value);
            setFormula('');
          }}
        >
          <option value="contact">Contacts</option>
          <option value="company">Companies</option>
          <option value="deal">Deals</option>
          <option value="task">Tasks</option>
          <option value="activity">Calls and meetings</option>
          <option value="ticket">Tickets</option>
          <option value="quote">Quotes</option>
          <option value="invoice">Invoices</option>
        </select>
      </Header>
      <ContactTabs current="fields" can={can} />
      <p className="muted">
        {['contact', 'company', 'deal'].includes(objectType)
          ? 'Add your own fields, like "Favourite flower" or "Contract end". They show on each record, in lists, imports, reports and automations.'
          : 'Add your own fields, like "Room" or "Order reference". They show on each record, for your team only.'}
      </p>
      {objectType === 'contact' && can('personalDetails') ? (
        <PersonalDetailsCard can={can} onAdded={fields.reload} />
      ) : null}
      <Card title="New field">
        <SpecForm
          key={objectType}
          specs={[
            { key: 'label', label: 'Field name', required: true },
            {
              key: 'type',
              label: 'Kind',
              type: 'select',
              required: true,
              options: [
                { value: 'text', label: 'Text' },
                { value: 'number', label: 'Number' },
                { value: 'date', label: 'Date' },
                { value: 'boolean', label: 'Yes / no' },
                { value: 'select', label: 'Pick from a list' },
                { value: 'calculated', label: 'Calculated from other fields' },
              ],
            },
            {
              key: 'options',
              label: 'Choices (for "Pick from a list"), comma separated',
              wide: true,
            },
            { key: 'required', label: 'Required', type: 'checkbox' },
          ]}
          initial={{ type: 'text' }}
          submit="Add field"
          onSubmit={async (v) => {
            const label = String(v.label);
            const key = label
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_')
              .replace(/^_+|_+$/g, '')
              .replace(/^(\d)/, 'f_$1')
              .slice(0, 60);
            const options =
              v.type === 'select'
                ? (typeof v.options === 'string' ? v.options : '')
                    .split(',')
                    .map((o) => o.trim())
                    .filter((o) => o !== '')
                : undefined;
            await call('defineCustomField', {
              field: {
                objectType,
                key: key === '' ? 'field' : key,
                label,
                ...(v.type === 'calculated' ? { type: 'number', formula } : { type: v.type }),
                ...(options === undefined ? {} : { options }),
                ...(v.required === true ? { required: true } : {}),
              },
            });
            setFormula('');
            fields.reload();
          }}
        >
          {(values) =>
            values.type === 'calculated' ? (
              <FormulaBox
                objectType={objectType}
                fields={fields.data ?? []}
                value={formula}
                onChange={setFormula}
              />
            ) : null
          }
        </SpecForm>
      </Card>
      <ErrorNote error={fields.error} />
      {fields.data === null ? (
        <Loading what="fields" />
      ) : fields.data.length === 0 ? (
        <Empty>No fields of your own yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Field</th>
              <th>Key</th>
              <th>Kind</th>
              <th>Choices</th>
              {can('updateCustomField') ? <th>Change</th> : null}
            </tr>
          </thead>
          <tbody>
            {fields.data.map((f) => (
              <tr key={f.key}>
                <td>
                  {f.label} {f.required ? <Badge>required</Badge> : null}
                </td>
                <td className="muted">{f.key}</td>
                <td>{f.formula === null ? f.type : `calculated: ${f.formula}`}</td>
                <td>{f.options.join(', ') || '—'}</td>
                {can('updateCustomField') ? (
                  <td>
                    <button
                      type="button"
                      aria-label={`Change or delete ${f.label}`}
                      onClick={() => {
                        setChanging(f.id);
                      }}
                    >
                      Change or delete
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {field === undefined ? null : (
        <FieldEditor
          key={field.id}
          field={field}
          done={() => {
            setChanging(null);
            fields.reload();
          }}
        />
      )}
      {(objectType === 'contact' || objectType === 'company') && can('saveEntryRules') ? (
        <EntryRulesCard key={objectType} type={objectType === 'company' ? 'company' : 'contact'} />
      ) : null}
    </>
  );
}

/** A formula, with buttons that put a field's name where the cursor is. */
function FormulaBox({
  objectType,
  fields,
  value,
  onChange,
}: {
  objectType: string;
  fields: CustomField[];
  value: string;
  onChange: (formula: string) => void;
}) {
  const box = useRef<HTMLInputElement>(null);
  const usable = [
    ...(objectType === 'deal' ? [{ key: 'amount', label: 'Deal amount' }] : []),
    ...fields.filter(
      (f) =>
        f.type === 'number' && f.formula === null && !(objectType === 'deal' && f.key === 'amount'),
    ),
  ];
  const dates = fields.filter((f) => f.type === 'date');
  const put = (text: string) => {
    const from = box.current?.selectionStart ?? value.length;
    const to = box.current?.selectionEnd ?? from;
    onChange(`${value.slice(0, from)}${text}${value.slice(to)}`);
    box.current?.focus();
  };
  const [first, second] = dates;
  return (
    <div className="wide">
      <Field label="Formula">
        <input
          ref={box}
          required
          maxLength={500}
          placeholder="{seats} * {price}"
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      </Field>
      <div className="row" role="group" aria-label="Add a field to the formula">
        {usable.map((f) => (
          <button
            key={f.key}
            type="button"
            className="small"
            onClick={() => {
              put(`{${f.key}}`);
            }}
          >
            {f.label}
          </button>
        ))}
        {first === undefined || second === undefined ? null : (
          <>
            <button
              type="button"
              className="small"
              onClick={() => {
                put(`days({${first.key}}, {${second.key}})`);
              }}
            >
              Days between two dates
            </button>
            <button
              type="button"
              className="small"
              onClick={() => {
                put(`workdays({${first.key}}, {${second.key}})`);
              }}
            >
              Working days between two dates
            </button>
          </>
        )}
      </div>
      {first === undefined || second === undefined ? null : (
        <p className="muted small">
          Counts from the first date to the second: swap them if they are the wrong way round.
          Working days leave out Saturdays and Sundays. Your dates:{' '}
          {dates.map((f) => `${f.label} is {${f.key}}`).join(', ')}.
        </p>
      )}
      <p className="muted small">
        {usable.length === 0 && second === undefined
          ? 'Add a number field, or two date fields, first: formulas are worked out from those.'
          : 'Use + - * / and ( ). It stays empty while a number it needs is missing.'}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- On a contact's page

const CHANNEL = { email: 'Email', sms: 'Texts', whatsapp: 'WhatsApp' } as const;
const channelWord = (c: keyof typeof CHANNEL) =>
  c === 'whatsapp' ? 'WhatsApp' : CHANNEL[c].toLowerCase();

interface ConsentRow {
  channel: keyof typeof CHANNEL;
  address: string | null;
  subscription: {
    status: 'subscribed' | 'unsubscribed';
    basis: string;
    source: string;
    updatedAt: string;
  } | null;
  suppressed: string | null;
}

/** Marketing permission per channel, with the legal basis and where it came from. */
export function ConsentCard({ contactId, can }: { contactId: string; can: Can }) {
  const consent = useLoad<ConsentRow[]>('consent', { contactId });
  const [basis, setBasis] = useState('consent');
  const { error, run } = useAction();
  if (consent.error !== null) return <ErrorNote error={consent.error} />;
  if (consent.data === null) return null;
  return (
    <Card title="Marketing permission">
      <table className="table">
        <tbody>
          {consent.data.map((r) => (
            <tr key={r.channel}>
              <td>{CHANNEL[r.channel]}</td>
              <td>
                {r.address === null ? (
                  <span className="muted">No {r.channel === 'email' ? 'email' : 'phone'}</span>
                ) : r.suppressed !== null ? (
                  <Badge tone="bad">Blocked: {r.suppressed.replaceAll('_', ' ')}</Badge>
                ) : r.subscription?.status === 'subscribed' ? (
                  <Badge tone="good">
                    Subscribed ({r.subscription.basis.replaceAll('_', ' ')})
                  </Badge>
                ) : r.subscription?.status === 'unsubscribed' ? (
                  <Badge tone="warn">Unsubscribed</Badge>
                ) : (
                  <span className="muted">Not asked yet</span>
                )}
                {r.subscription === null ? null : (
                  <span className="muted">
                    {' '}
                    · {r.subscription.source}, {day(r.subscription.updatedAt)}
                  </span>
                )}
              </td>
              <td className="row">
                {r.address === null || !can('subscribe') ? null : r.subscription?.status ===
                    'subscribed' && r.suppressed === null ? (
                  <button
                    type="button"
                    onClick={() => {
                      void run(async () => {
                        await call('unsubscribe', { contactId, channel: r.channel });
                        consent.reload();
                      });
                    }}
                  >
                    Unsubscribe {channelWord(r.channel)}
                  </button>
                ) : r.suppressed === null ? (
                  <button
                    type="button"
                    onClick={() => {
                      void run(async () => {
                        await call('subscribe', {
                          contactId,
                          subscription: { channel: r.channel, basis, source: 'Recorded in SAM' },
                        });
                        consent.reload();
                      });
                    }}
                  >
                    Mark {channelWord(r.channel)} subscribed
                  </button>
                ) : can('unsuppress') ? (
                  <button
                    type="button"
                    onClick={() => {
                      void run(async () => {
                        await call('unsuppress', { contactId, channel: r.channel });
                        consent.reload();
                      });
                    }}
                  >
                    Unblock
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {can('subscribe') ? (
        <Field label="Reason we may send marketing">
          <select
            value={basis}
            onChange={(e) => {
              setBasis(e.target.value);
            }}
          >
            {opt(['consent', 'legitimate_interest', 'contract'], (v) =>
              v === 'consent'
                ? 'They agreed (consent)'
                : v === 'contract'
                  ? 'They are a customer (contract)'
                  : 'Legitimate interest',
            ).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <ErrorNote error={error} />
      <AdConsentLine contactId={contactId} can={can} />
    </Card>
  );
}

/** Edit a contact's details, company and own fields. */
export function EditContact({
  contact,
  onDone,
}: {
  contact: Contact & {
    custom?: Record<string, unknown>;
    source?: string | null;
    companyId?: string | null;
  };
  onDone: (saved: boolean) => void;
}) {
  const custom = useLoad<CustomField[]>('customFields', { objectType: 'contact' });
  const companies = useLoad<Page<Company>>('companies', { limit: 200 });
  if (custom.data === null || companies.data === null) return <Loading what="fields" />;
  const specs: FieldSpec[] = [
    ...CONTACT_FIELDS,
    {
      key: 'companyId',
      label: 'Company',
      type: 'select',
      options: companies.data.items.map((c) => ({ value: c.id, label: c.name })),
    },
    ...customSpecs(custom.data),
  ];
  const initial: Record<string, string | boolean> = {};
  for (const s of CONTACT_FIELDS) {
    const v = (contact as unknown as Record<string, unknown>)[s.key];
    if (typeof v === 'string') initial[s.key] = v;
  }
  if (typeof contact.companyId === 'string') initial.companyId = contact.companyId;
  Object.assign(initial, customInitial(custom.data, contact.custom));
  return (
    <SpecForm
      specs={specs}
      initial={initial}
      submit="Save details"
      onCancel={() => {
        onDone(false);
      }}
      onSubmit={async (values) => {
        await saveRecord('updateContact', contact.id, recordPatch(specs, values), contact);
        onDone(true);
      }}
    >
      <Calculated fields={custom.data} custom={contact.custom} />
    </SpecForm>
  );
}

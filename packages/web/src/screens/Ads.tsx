import { useState } from 'react';
import { call, day, ownMoney, saveFile } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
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
import { shrink } from './EmailDesigner.js';
import { MarketingTabs } from './Marketing.js';
import { base64 } from './RecordCards.js';

type Can = (op: string) => boolean;

interface Limit {
  max: number;
  least?: number;
  most?: number;
}
interface Company {
  name: string;
  headline: Limit | null;
  text: Limit | null;
  note: string;
  search: boolean;
}
interface Results {
  currency: string;
  from: string | null;
  until: string | null;
  costCents: number;
  clicks: number;
  leads: number;
  customers: number;
  wonCents: number;
  costPerLeadCents: number | null;
  returnPercent: number | null;
  leftOut: string[];
  warnings: { kind: string; text: string }[];
}
interface Plan {
  id: string;
  service: string;
  name: string;
  goal: string;
  pageUrl: string;
  area: string;
  keywords: string[];
  currency: string;
  dailyCents: number;
  startsOn: string | null;
  endsOn: string | null;
  headlines: string[];
  texts: string[];
  pictureId: string | null;
  warnCents: number | null;
  link: string;
  problems: string[];
  results: Results;
}
interface Loaded {
  companies: Record<string, Company>;
  goals: Record<string, string>;
  currency: string;
  plans: Plan[];
}

export function Ads({ can }: { can: Can }) {
  const all = useLoad<Loaded>('adPlans');
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const d = all.data;
  return (
    <>
      <Header title="Ads">
        {can('saveAdPlan') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            Plan an ad campaign
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="ads" can={can} />
      <p>
        Plan your ads here, take them to the ad company, and see which ones bring customers. SAM
        never spends money: you put every ad live yourself, on the ad company’s own screen.
      </p>
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="your ads" />
      ) : (
        <>
          {editing === null ? null : (
            <PlanForm
              key={editing === 'new' ? 'new' : editing.id}
              plan={editing === 'new' ? null : editing}
              all={d}
              can={can}
              close={(saved) => {
                setEditing(null);
                if (saved !== undefined) {
                  setOpen(saved);
                  all.reload();
                }
              }}
            />
          )}
          {d.plans.length === 0 && editing === null ? <Empty>No ad campaign yet.</Empty> : null}
          {d.plans.map((p) => (
            <PlanCard
              key={p.id}
              plan={p}
              company={d.companies[p.service]}
              can={can}
              open={open === p.id}
              toggle={() => {
                setOpen(open === p.id ? null : p.id);
              }}
              edit={() => {
                setEditing(p);
                window.scrollTo({ top: 0 });
              }}
              reload={all.reload}
            />
          ))}
          {d.plans.length > 0 && can('saveAdReport') ? (
            <ReadReport all={d} done={all.reload} />
          ) : null}
          {can('exportAdCustomers') ? <CustomersFile /> : null}
        </>
      )}
    </>
  );
}

const count = (n: number, one: string, many = `${one}s`) => `${String(n)} ${n === 1 ? one : many}`;
/** Letters as the ad company counts them: Microsoft counts a wide one twice (core's adLength). */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/g; // prettier-ignore
const lengthOf = (service: string, text: string) =>
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- the ad companies count characters, not what looks like one
  [...text].length + (service === 'microsoft' ? (text.match(WIDE) ?? []).length : 0);
const linesOf = (text: string) =>
  text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '');

/** How long each line is, next to what the ad company takes. */
function Lengths({
  service,
  text,
  limit,
  what,
}: {
  service: string;
  text: string;
  limit: Limit | null;
  what: string;
}) {
  const lines = linesOf(text);
  if (lines.length === 0) return null;
  return (
    <ul className="plain small" aria-label={`Length of each ${what}`}>
      {lines.map((l, i) => {
        const n = lengthOf(service, l);
        const over = limit !== null && n > limit.max;
        return (
          <li key={i} className={over ? 'error' : 'muted'}>
            {what} {i + 1}: {n}
            {limit === null ? ' characters' : ` of ${String(limit.max)} characters`}
            {over ? ', too long' : ''}
          </li>
        );
      })}
    </ul>
  );
}

function PlanForm({
  plan,
  all,
  can,
  close,
}: {
  plan: Plan | null;
  all: Loaded;
  can: Can;
  close: (saved?: string) => void;
}) {
  const [v, setV] = useState(() => ({
    service: plan?.service ?? 'google',
    name: plan?.name ?? '',
    goal: plan?.goal ?? 'leads',
    pageUrl: plan?.pageUrl ?? '',
    area: plan?.area ?? '',
    keywords: plan?.keywords.join('\n') ?? '',
    currency: plan?.currency ?? all.currency,
    daily: plan === null ? '' : String(plan.dailyCents / 100),
    startsOn: plan?.startsOn ?? '',
    endsOn: plan?.endsOn ?? '',
    headlines: plan?.headlines.join('\n') ?? '',
    texts: plan?.texts.join('\n') ?? '',
    warnAfter: plan?.warnCents == null ? '' : String(plan.warnCents / 100),
  }));
  const [pictureId, setPictureId] = useState(plan?.pictureId ?? null);
  const picture = useAction();
  const { busy, error, run } = useAction();
  const company = all.companies[v.service];
  const set = (key: keyof typeof v) => (e: { target: { value: string } }) => {
    setV({ ...v, [key]: e.target.value });
  };
  const search = company?.search === true;
  return (
    <Card title={plan === null ? 'New ad campaign' : `Change ${plan.name}`}>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const saved = await call<{ id: string }>('saveAdPlan', {
              ...(plan === null ? {} : { id: plan.id }),
              plan: {
                ...v,
                daily: Number(v.daily),
                endsOn: v.endsOn === '' ? null : v.endsOn,
                keywords: search ? linesOf(v.keywords) : [],
                headlines: linesOf(v.headlines),
                texts: linesOf(v.texts),
                warnAfter: v.warnAfter === '' ? null : Number(v.warnAfter),
                pictureId: search ? null : pictureId,
              },
            });
            close(saved.id);
          });
        }}
      >
        <Field label="Where you advertise">
          <select value={v.service} disabled={plan !== null} onChange={set('service')}>
            {Object.entries(all.companies).map(([key, c]) => (
              <option key={key} value={key}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Name of the campaign">
          <input required maxLength={120} value={v.name} onChange={set('name')} />
        </Field>
        <Field label="What it is for">
          <select value={v.goal} onChange={set('goal')}>
            {Object.entries(all.goals).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Page it leads to">
          <input
            required
            type="url"
            placeholder="https://…"
            value={v.pageUrl}
            onChange={set('pageUrl')}
          />
        </Field>
        <Field label="Most to spend a day">
          <input
            required
            type="number"
            min="0.01"
            step="0.01"
            value={v.daily}
            onChange={set('daily')}
          />
        </Field>
        <Field label="Currency of your ad account">
          <input required maxLength={3} value={v.currency} onChange={set('currency')} />
        </Field>
        <Field label="First day">
          <input required type="date" value={v.startsOn} onChange={set('startsOn')} />
        </Field>
        <Field label="Last day (empty: until you stop it)">
          <input type="date" value={v.endsOn} onChange={set('endsOn')} />
        </Field>
        <div className="wide">
          <Field label="Where the ads show, one place on a line">
            <textarea rows={2} placeholder="Leeds" value={v.area} onChange={set('area')} />
          </Field>
        </div>
        {search ? (
          <div className="wide">
            <Field label="What people search for, one on a line">
              <textarea rows={3} value={v.keywords} onChange={set('keywords')} />
            </Field>
          </div>
        ) : null}
        {can('suggestAdTexts') ? (
          <Ideas
            service={v.service}
            goal={v.goal}
            take={(key, line) => {
              setV((old) => ({ ...old, [key]: [...linesOf(old[key]), line].join('\n') }));
            }}
          />
        ) : null}
        <div className="wide">
          <Field label="Headlines, one on a line">
            <textarea rows={4} value={v.headlines} onChange={set('headlines')} />
          </Field>
          <Lengths
            service={v.service}
            text={v.headlines}
            limit={company?.headline ?? null}
            what="Headline"
          />
        </div>
        <div className="wide">
          <Field label="Texts, one on a line">
            <textarea rows={4} value={v.texts} onChange={set('texts')} />
          </Field>
          <Lengths service={v.service} text={v.texts} limit={company?.text ?? null} what="Text" />
          <p className="muted small">{company?.note}</p>
        </div>
        {search ? null : (
          <div className="wide">
            <Field label="Picture for the ad">
              <input
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file === undefined) return;
                  void picture.run(async () => {
                    const { id } = await call<{ id: string }>('addEmailPicture', {
                      ...(await shrink(file)),
                    });
                    setPictureId(id);
                  });
                }}
              />
            </Field>
            <ErrorNote error={picture.error} />
            {pictureId === null ? null : (
              <>
                <AdPicture id={pictureId} alt="The picture for this ad" />
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    setPictureId(null);
                  }}
                >
                  Take the picture away
                </button>
              </>
            )}
          </div>
        )}
        <Field label="Warn me when this much is spent and nobody got in touch">
          <input
            type="number"
            min="0.01"
            step="0.01"
            placeholder="No warning"
            value={v.warnAfter}
            onChange={set('warnAfter')}
          />
        </Field>
        <ErrorNote error={error} />
        <div className="row">
          <button type="submit" className="primary" disabled={busy || picture.busy}>
            Save the plan
          </button>
          <button
            type="button"
            onClick={() => {
              close();
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

function AdPicture({ id, alt }: { id: string; alt: string }) {
  const r = useLoad<{ url: string }>('emailPicture', { id });
  return r.data === null ? null : <img className="block-image" src={r.data.url} alt={alt} />;
}

/** What the AI would write. Nothing is used until the person picks it. */
function Ideas({
  service,
  goal,
  take,
}: {
  service: string;
  goal: string;
  take: (key: 'headlines' | 'texts', line: string) => void;
}) {
  const [about, setAbout] = useState('');
  const [ideas, setIdeas] = useState<{
    headlines: string[];
    texts: string[];
    warning: string | null;
  } | null>(null);
  const [used, setUsed] = useState<readonly string[]>([]);
  const { busy, error, run } = useAction();
  return (
    <div className="wide">
      <Field label="Ask the AI for ideas: what is the ad about?">
        <input
          value={about}
          maxLength={1000}
          placeholder="Boiler service before winter, for homes in Leeds"
          onChange={(e) => {
            setAbout(e.target.value);
          }}
        />
      </Field>
      <button
        type="button"
        disabled={busy || about.trim().length < 3}
        onClick={() => {
          void run(async () => {
            setIdeas(await call('suggestAdTexts', { service, goal, about }));
            setUsed([]);
          });
        }}
      >
        {busy ? 'Thinking…' : 'Suggest words'}
      </button>
      <ErrorNote error={error} />
      {ideas === null ? null : (
        <div role="status">
          <p>
            <Badge>AI suggestions</Badge> Read them before you use one. The AI can be wrong about
            your business.
          </p>
          {ideas.warning === null ? null : <p className="error">{ideas.warning}</p>}
          <ul className="plain">
            {(['headlines', 'texts'] as const).flatMap((key) =>
              ideas[key].map((line) => (
                <li key={key + line} className="row">
                  <button
                    type="button"
                    className="small"
                    disabled={used.includes(key + line)}
                    aria-label={`Use as ${key === 'headlines' ? 'headline' : 'text'}: ${line}`}
                    onClick={() => {
                      take(key, line);
                      setUsed([...used, key + line]);
                    }}
                  >
                    {used.includes(key + line) ? 'Added' : 'Use'}
                  </button>
                  <span>
                    <span className="muted small">
                      {key === 'headlines' ? 'Headline' : 'Text'}:
                    </span>{' '}
                    {line}
                  </span>
                </li>
              )),
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function PlanCard({
  plan: p,
  company,
  can,
  open,
  toggle,
  edit,
  reload,
}: {
  plan: Plan;
  company: Company | undefined;
  can: Can;
  open: boolean;
  toggle: () => void;
  edit: () => void;
  reload: () => void;
}) {
  const r = p.results;
  const m = (cents: number) => ownMoney(cents, r.currency);
  const facts: [string, string][] = [
    ['Cost', r.from === null ? 'No report yet' : m(r.costCents)],
    ['Clicks', r.from === null ? 'No report yet' : String(r.clicks)],
    ['Leads', String(r.leads)],
    ['Customers', String(r.customers)],
    ['Money won', m(r.wonCents)],
    ['Cost per lead', r.costPerLeadCents === null ? '—' : m(r.costPerLeadCents)],
    ['Return', r.returnPercent === null ? '—' : `${String(r.returnPercent)}%`],
  ];
  return (
    <Card title={p.name}>
      <p>
        <Badge>{company?.name ?? p.service}</Badge> {ownMoney(p.dailyCents, p.currency)} a day
        {p.startsOn === null ? '' : `, from ${day(p.startsOn)}`}
        {p.endsOn === null ? '' : ` to ${day(p.endsOn)}`}
      </p>
      {r.warnings.map((w) => (
        <p key={w.kind} className="error" role="alert">
          {w.text}
        </p>
      ))}
      <dl className="ad-facts">
        {facts.map(([k, value]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {r.from === null || r.until === null ? null : (
        <p className="muted small">
          Cost and clicks are from your reports for {day(r.from)} to {day(r.until)}.
          {r.leftOut.length === 0
            ? ''
            : ` Amounts in ${r.leftOut.join(', ')} are not counted, because SAM has no exchange rate for them.`}
        </p>
      )}
      {p.problems.length === 0 ? null : (
        <ul className="small">
          {p.problems.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      <div className="row">
        <button type="button" aria-expanded={open} onClick={toggle}>
          {open ? 'Close the steps' : `Take it to ${company?.name ?? 'the ad company'}`}
        </button>
        {can('saveAdPlan') ? (
          <button type="button" aria-label={`Change ${p.name}`} onClick={edit}>
            Change
          </button>
        ) : null}
        {can('deleteAdPlan') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete ${p.name}, with what it cost and brought? Ads that are already live stay live at the ad company until you stop them there.`}
            run={() => call('deleteAdPlan', { id: p.id })}
            done={reload}
          />
        ) : null}
      </div>
      {open ? <Handover plan={p} /> : null}
    </Card>
  );
}

function Handover({ plan }: { plan: Plan }) {
  const r = useLoad<{
    file: { name: string; csv: string } | null;
    steps: { text: string; copy: { label: string; value: string }[] }[];
  }>('adHandover', { id: plan.id }, [plan]);
  const picture = useLoad<{ url: string }>(plan.pictureId === null ? null : 'emailPicture', {
    id: plan.pictureId ?? '',
  });
  if (r.error !== null) return <ErrorNote error={r.error} />;
  if (r.data === null) return <Loading what="the steps" />;
  const { file, steps } = r.data;
  const kind = /^data:image\/(\w+)/.exec(picture.data?.url ?? '')?.[1] ?? 'png';
  return (
    <div>
      {file === null ? null : (
        <p>
          <button
            type="button"
            className="primary"
            onClick={() => {
              saveFile(file.name, file.csv, 'text/csv');
            }}
          >
            Save the file
          </button>{' '}
          <span className="muted">The campaign in it is paused.</span>
        </p>
      )}
      <ol className="ad-steps">
        {steps.map((s, i) => (
          <li key={i}>
            {s.text}
            {s.copy.map((c) => (
              <CopyBox key={c.label + c.value} label={c.label} value={c.value} />
            ))}
          </li>
        ))}
      </ol>
      {picture.data === null ? null : (
        <p>
          <a className="button" href={picture.data.url} download={`ad-picture.${kind}`}>
            Save the picture
          </a>
        </p>
      )}
      <p className="muted small">
        SAM sees who came from an ad when it leads to one of your SAM landing pages, or to your own
        website with SAM’s visits line in it, when the visitor agreed to be remembered.
      </p>
    </div>
  );
}

type Need = 'campaign' | 'cost' | 'order' | 'decimal' | 'currency' | 'dates';
interface Read {
  headings: string[];
  sample: string[][];
  columns: Record<string, number | null>;
  needs: Need[];
  from: string | null;
  until: string | null;
  campaigns: {
    name: string;
    planId: string | null;
    costs: { currency: string; cents: number }[];
    clicks: number;
  }[];
  unread: number;
}
interface Answers {
  columns: Record<string, number | null>;
  order?: string;
  decimal?: string;
  currency?: string;
  from?: string;
  until?: string;
  match: Record<string, string>;
}
const COLUMN_NAMES = { campaign: 'Name of the campaign', cost: 'What it cost', clicks: 'Clicks', currency: 'Currency', day: 'Day', from: 'First day of the report', until: 'Last day of the report' }; // prettier-ignore

function ReadReport({ all, done }: { all: Loaded; done: () => void }) {
  const [service, setService] = useState(all.plans[0]?.service ?? 'google');
  const [data, setData] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Answers>({ columns: {}, match: {} });
  const [seen, setSeen] = useState<Read | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [currency, setCurrency] = useState(all.currency);
  const [dates, setDates] = useState({ from: '', until: '' });
  const { busy, error, run } = useAction();
  const look = async (next: Answers, file: string) => {
    setSeen(await call<Read>('readAdReport', { service, data: file, ...next }));
    setAnswers(next);
  };
  const answer = (part: Partial<Answers>) => {
    if (data !== null) void run(() => look({ ...answers, ...part }, data));
  };
  const mine = all.plans.filter((p) => p.service === service);
  // Those SAM asked about once stay on screen, so an answer can still be changed.
  const askColumns = seen !== null && (seen.needs.some((n) => n === 'campaign' || n === 'cost') || Object.keys(answers.columns).length > 0); // prettier-ignore
  return (
    <Card title="Read a report">
      <p>
        Download the report of your campaigns from the ad company as a CSV file, best with one row
        for each day, and choose it here. Reading the same days twice counts them once.
      </p>
      <div className="row">
        <Field label="The report is from">
          <select
            value={service}
            onChange={(e) => {
              setService(e.target.value);
              setSeen(null);
              setData(null);
            }}
          >
            {Object.entries(all.companies)
              .filter(([key]) => all.plans.some((p) => p.service === key))
              .map(([key, c]) => (
                <option key={key} value={key}>
                  {c.name}
                </option>
              ))}
          </select>
        </Field>
        <Field label="Report file">
          <input
            type="file"
            accept=".csv,.tsv,.txt"
            disabled={busy}
            onChange={(e) => {
              const input = e.target;
              const file = input.files?.[0];
              if (file === undefined) return;
              setNote(null);
              setSeen(null);
              void run(async () => {
                const bytes = await base64(file);
                setData(bytes);
                await look({ columns: {}, match: {} }, bytes);
              }).then(() => {
                // So the same file can be chosen again.
                input.value = '';
              });
            }}
          />
        </Field>
      </div>
      <ErrorNote error={error} />
      {note === null ? null : (
        <p className="good" role="status">
          {note}
        </p>
      )}
      {seen === null || data === null ? null : (
        <>
          {askColumns ? (
            <>
              <p>
                <strong>Which column is what?</strong> These are the first lines of the file:
              </p>
              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      {seen.headings.map((h, i) => (
                        <th key={i}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {seen.sample.map((r, i) => (
                      <tr key={i}>
                        {seen.headings.map((_, k) => (
                          <td key={k}>{r[k]}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="form-grid">
                {Object.entries(COLUMN_NAMES).map(([key, label]) => (
                  <Field key={key} label={label}>
                    <select
                      value={seen.columns[key] ?? ''}
                      onChange={(e) => {
                        const at = e.target.value === '' ? null : Number(e.target.value);
                        answer({ columns: { ...answers.columns, [key]: at } });
                      }}
                    >
                      <option value="">Not in the file</option>
                      {seen.headings.map((h, i) => (
                        <option key={i} value={i}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </Field>
                ))}
              </div>
            </>
          ) : null}
          {seen.needs.includes('order') || answers.order !== undefined ? (
            <Field label="How are the days written in this file?">
              <select
                value={answers.order ?? ''}
                onChange={(e) => {
                  answer({ order: e.target.value });
                }}
              >
                <option value="" disabled>
                  Choose
                </option>
                <option value="dmy">Day first: 31/12/2026</option>
                <option value="mdy">Month first: 12/31/2026</option>
              </select>
            </Field>
          ) : null}
          {seen.needs.includes('decimal') || answers.decimal !== undefined ? (
            <Field label="How are amounts written in this file?">
              <select
                value={answers.decimal ?? ''}
                onChange={(e) => {
                  answer({ decimal: e.target.value });
                }}
              >
                <option value="" disabled>
                  Choose
                </option>
                <option value=".">1,234.56</option>
                <option value=",">1.234,56</option>
              </select>
            </Field>
          ) : null}
          {seen.needs.includes('currency') ? (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                answer({ currency });
              }}
            >
              <Field label="The file does not say the currency. Which one is it?">
                <input
                  required
                  maxLength={3}
                  value={currency}
                  onChange={(e) => {
                    setCurrency(e.target.value);
                  }}
                />
              </Field>
              <button type="submit" disabled={busy}>
                Use this currency
              </button>
            </form>
          ) : null}
          {seen.needs.includes('dates') ? (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                answer(dates);
              }}
            >
              <Field label="The file does not say its days. First day of the report">
                <input
                  required
                  type="date"
                  value={dates.from}
                  onChange={(e) => {
                    setDates({ ...dates, from: e.target.value });
                  }}
                />
              </Field>
              <Field label="Last day of the report">
                <input
                  required
                  type="date"
                  min={dates.from}
                  value={dates.until}
                  onChange={(e) => {
                    setDates({ ...dates, until: e.target.value });
                  }}
                />
              </Field>
              <button type="submit" disabled={busy}>
                Use these days
              </button>
            </form>
          ) : null}
          {seen.needs.length > 0 ? null : (
            <>
              <p role="status">
                {seen.from === null || seen.until === null
                  ? ''
                  : `This report covers ${day(seen.from)} to ${day(seen.until)}. `}
                Which plan is each campaign in the file?
              </p>
              <ul className="plain">
                {seen.campaigns.map((c) => (
                  <li key={c.name}>
                    <Field
                      label={`${c.name}: ${c.costs.map((x) => ownMoney(x.cents, x.currency)).join(' and ')}, ${count(c.clicks, 'click')}`}
                    >
                      <select
                        value={c.planId ?? ''}
                        onChange={(e) => {
                          answer({ match: { ...answers.match, [c.name]: e.target.value } });
                        }}
                      >
                        <option value="">Leave it out</option>
                        {mine.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </li>
                ))}
              </ul>
              {seen.unread === 0 ? null : (
                <p className="error">
                  {count(seen.unread, 'row')} could not be read and will not be counted.
                </p>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy || seen.campaigns.every((c) => c.planId === null)}
                onClick={() => {
                  void run(async () => {
                    const r = await call<{ campaigns: number; from: string; until: string }>(
                      'saveAdReport',
                      { service, data, ...answers },
                    );
                    setSeen(null);
                    setData(null);
                    setNote(
                      `Counted ${count(r.campaigns, 'campaign')} for ${day(r.from)} to ${day(r.until)}.`,
                    );
                    done();
                  });
                }}
              >
                Count this report
              </button>
            </>
          )}
        </>
      )}
    </Card>
  );
}

interface Check {
  customers: number;
  leftOut: { why: string; people: number }[];
}

/** Which clicks became customers, as a file for Google. */
function CustomersFile() {
  const [name, setName] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Tell Google which clicks became customers">
      <p>
        Google can then look for more people like them. The file holds the click, the time and the
        value of each sale, and no names or addresses. Only people who said yes to advertising
        services are in it.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void run(async () => {
            setCheck(await call('adCustomers'));
          });
        }}
      >
        Count the customers
      </button>
      {check === null ? null : (
        <div role="status">
          <p>
            Customers for the file: <strong>{check.customers}</strong>.
          </p>
          {check.leftOut.length === 0 ? null : (
            <>
              <p>Left out:</p>
              <ul>
                {check.leftOut.map((l) => (
                  <li key={l.why}>
                    {l.people} {l.why}
                  </li>
                ))}
              </ul>
            </>
          )}
          {check.customers === 0 ? null : (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  const f = await call<{ name: string; csv: string }>('exportAdCustomers', {
                    conversion: name,
                  });
                  saveFile(f.name, f.csv, 'text/csv');
                });
              }}
            >
              <Field label="Name of the conversion action in Google Ads, exactly as it is there">
                <input
                  required
                  maxLength={100}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                  }}
                />
              </Field>
              <button type="submit" className="primary" disabled={busy}>
                Save the file for Google
              </button>
            </form>
          )}
        </div>
      )}
      <ErrorNote error={error} />
      <p className="muted small">
        This is Google’s older way to import sales from clicks. Google now points to its Data
        Manager for new set-ups, so your account may ask you to go there.
      </p>
    </Card>
  );
}

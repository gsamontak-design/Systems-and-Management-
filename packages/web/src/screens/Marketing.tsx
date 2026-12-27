import { useState } from 'react';
import { call, day, money, personName, typedTime, when, type Contact, type Page } from '../api.js';
import { ActionButton, CopyBox, SpecForm, Tabs, opt, type FieldSpec } from '../kit.js';
import { CampaignMeaning, PlanCampaign } from './CampaignPlan.js';
import {
  ApprovalBar,
  FormPopupCard,
  PageTestCard,
  type FormPopup,
  type PageTest,
} from './MarketingExtras.js';
import { extraArgs, NO_EXTRAS, SendExtras, TemplateFilesCard, type Extras } from './EmailExtras.js';
import {
  ANSWER_NAMES,
  BlockedSendersCard,
  ChoicesInput,
  FormFilesNote,
  FormRulesFields,
  FormStateLine,
  HeldEntriesCard,
  SaveAnswer,
  type FormRules,
  type FormState,
} from './FormExtras.js';
import { cleanPrice, FormPriceFields, type FormPrice } from './FormPrice.js';
import { EmailDesigner, EmailView } from './EmailDesigner.js';
import {
  BestTime,
  RobotNote,
  SubjectLines,
  SubjectTestNote,
  TestPlan,
  type RobotCounts,
  type SubjectVerdict,
} from './EmailMarketing.js';
import {
  AboutPicker,
  EmailCheckCard,
  InboxPreviewCard,
  SavedBlocksCard,
  UsedNote,
  useFolders,
  usesRecords,
  type About,
} from './EmailTools.js';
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
import { OnlinePayCard } from './OnlinePay.js';
import { PageFromWords } from './PageFromWords.js';
import { OwnSurveysCard } from './OwnSurveys.js';
import { CampaignSocialCard, type CampaignPosts } from './SocialPost.js';
import { isRich, newRichBlock, RICH_NAMES, RichBlockEditor, type RichBlock } from './PageBlocks.js';
import { say } from '../language.js';

type Can = (op: string) => boolean;

export function MarketingTabs({ current, can }: { current: string; can: Can }) {
  return (
    <Tabs
      current={current}
      tabs={[
        { path: 'emails', label: 'Emails' },
        { path: 'texts', label: 'Texts', show: can('textCampaigns') },
        { path: 'forms', label: 'Forms', show: can('forms') },
        { path: 'pages', label: 'Landing pages', show: can('landingPages') },
        { path: 'gatherings', label: 'Events', show: can('gatherings') },
        { path: 'surveys', label: 'Surveys', show: can('surveyResults') },
        { path: 'reviews', label: 'Reviews', show: can('reviewRequests') },
        { path: 'website', label: 'Website visits', show: can('websiteTracking') },
        { path: 'calendar', label: 'Calendar', show: can('marketingCalendar') },
        { path: 'campaigns', label: 'Campaigns', show: can('campaigns') },
        { path: 'ads', label: 'Ads', show: can('adPlans') },
        { path: 'social', label: 'Social and advertising', show: can('socialAccounts') },
        { path: 'pictures', label: 'Pictures', show: can('pictureIdea') },
        { path: 'found', label: 'Being found', show: can('siteChecks') },
        { path: 'ai-visitors', label: 'AI visitors', show: can('assistantAsks') },
        { path: 'links', label: 'Tracking links', show: can('trackingLinks') },
      ]}
    />
  );
}

interface Template {
  id: string;
  name: string;
  subject: string;
  body: string;
  kind: 'marketing' | 'transactional';
  topic: string | null;
  updatedAt: string;
}

interface EmailTopic {
  key: string;
  name: string;
  description: string | null;
}

/** The email fields, with a topic to choose when the business has email topics. */
function useTemplateFields(): { specs: FieldSpec[]; topics: EmailTopic[] } {
  const topics = useLoad<EmailTopic[]>('emailTopics');
  const list = topics.data ?? [];
  return {
    topics: list,
    specs:
      list.length === 0
        ? TEMPLATE_FIELDS
        : [
            ...TEMPLATE_FIELDS.slice(0, 2),
            {
              key: 'topic',
              label: 'Topic (people can turn topics off)',
              type: 'select',
              options: [
                { value: '', label: 'General marketing' },
                ...list.map((t) => ({ value: t.key, label: t.name })),
              ],
            },
            ...TEMPLATE_FIELDS.slice(2),
          ],
  };
}

interface Segment {
  id: string;
  name: string;
  size?: number;
}

const TEMPLATE_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Name (only you see this)', required: true },
  {
    key: 'kind',
    label: 'Kind',
    type: 'select',
    required: true,
    options: [
      { value: 'marketing', label: 'Marketing (needs permission, has unsubscribe link)' },
      { value: 'transactional', label: 'Service message (receipts, bookings)' },
    ],
  },
  { key: 'subject', label: 'Subject', required: true, wide: true },
];

function FieldHelp() {
  const fields = useLoad<string[]>('templateFields');
  if (fields.data === null) return null;
  return (
    <p className="muted wide">
      Personal touches: {fields.data.map((f) => `{{${f}}}`).join(' ')} — add a fallback like{' '}
      {'{{firstName | there}}'}.
    </p>
  );
}

// ---------------------------------------------------------------- Emails

export function Emails({ can }: { can: Can }) {
  const list = useLoad<Template[]>('templates');
  const fields = useTemplateFields();
  const [adding, setAdding] = useState(false);
  const folders = useFolders('email', can);
  const [draft, setDraft] = useState('Hi {{firstName | there}},');
  return (
    <>
      <Header title="Marketing">
        {can('createTemplate') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New email
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="emails" can={can} />
      {can('emailHealth') ? <EmailHealthCard /> : null}
      {adding ? (
        <Card title="New email">
          <SpecForm
            specs={fields.specs}
            initial={{ kind: 'marketing' }}
            submit="Save email"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (template) => {
              const t = await call<Template>('createTemplate', {
                template: { ...template, body: draft },
              });
              go(`/emails/${t.id}`);
            }}
          >
            <EmailDesigner body={draft} onChange={setDraft} isNew />
            <FieldHelp />
          </SpecForm>
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {folders.bar}
      {list.data === null ? (
        <Loading what="emails" />
      ) : list.data.length === 0 ? (
        <Empty>No emails yet. Write one, then send it to a person or a list.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Subject</th>
              <th>Kind</th>
              <th>Changed</th>
              {folders.used ? <th>Folder</th> : null}
            </tr>
          </thead>
          <tbody>
            {folders.shown(list.data).map((t) => (
              <tr key={t.id}>
                <td>
                  <a href={`#/emails/${t.id}`}>{t.name}</a>
                </td>
                <td>{t.subject}</td>
                <td>
                  <Badge>{t.kind === 'marketing' ? 'marketing' : 'service'}</Badge>{' '}
                  {t.topic === null ? null : (
                    <Badge>{fields.topics.find((x) => x.key === t.topic)?.name ?? t.topic}</Badge>
                  )}
                </td>
                <td>{day(t.updatedAt)}</td>
                {folders.used ? <td>{folders.cell(t.id, t.name)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <SavedBlocksCard can={can} />
      <EmailTopics can={can} />
    </>
  );
}

/** The kinds of marketing email people can choose between on their preferences page. */
function EmailTopics({ can }: { can: Can }) {
  const topics = useLoad<EmailTopic[]>('emailTopics');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const action = useAction();
  return (
    <Card title="Email topics">
      <p className="muted">
        Sort your marketing emails into topics, such as Newsletter or Offers. The unsubscribe link
        then opens a page where people can keep the topics they want.
      </p>
      {topics.data === null || topics.data.length === 0 ? (
        <Empty>No topics yet: every marketing email is one general kind.</Empty>
      ) : (
        <ul className="list">
          {topics.data.map((t) => (
            <li key={t.key} className="row between">
              <span>
                <strong>{t.name}</strong>
                {t.description === null ? null : <span className="muted"> {t.description}</span>}
              </span>
              {can('deleteEmailTopic') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove topic ${t.name}`}
                  onClick={() => {
                    void action
                      .run(() => call('deleteEmailTopic', { key: t.key }))
                      .then(topics.reload);
                  }}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {can('createEmailTopic') ? (
        <form
          className="row add-row"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('createEmailTopic', {
                  topic: {
                    name,
                    ...(description.trim() === '' ? {} : { description }),
                  },
                }),
              )
              .then((ok) => {
                if (ok) {
                  setName('');
                  setDescription('');
                }
                topics.reload();
              });
          }}
        >
          <input
            aria-label="Topic name"
            placeholder="e.g. Newsletter"
            value={name}
            maxLength={60}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          <input
            aria-label="What it is (optional)"
            placeholder="e.g. Seasonal news, once a month"
            value={description}
            maxLength={200}
            onChange={(e) => {
              setDescription(e.target.value);
            }}
          />
          <button type="submit" disabled={name.trim() === '' || action.busy}>
            Add topic
          </button>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? topics.error} />
    </Card>
  );
}

interface EmailHealth {
  sent: number;
  bounceRate: number;
  unsubscribeRate: number;
  openRate: number | null;
  verdict: 'too_few' | 'good' | 'watch' | 'bad';
  advice: string[];
}

const VERDICTS = {
  too_few: { label: 'too few emails to tell', tone: 'plain' },
  good: { label: 'good', tone: 'good' },
  watch: { label: 'keep an eye on it', tone: 'warn' },
  bad: { label: 'needs fixing', tone: 'bad' },
};

/** Whether the marketing email of the last 30 days is welcome, and what to do if not. */
function EmailHealthCard() {
  const health = useLoad<EmailHealth>('emailHealth');
  if (health.data === null) return <ErrorNote error={health.error} />;
  const h = health.data;
  const verdict = VERDICTS[h.verdict];
  const numbers = [
    { label: 'Sent', value: String(h.sent) },
    { label: 'Bounced', value: `${String(h.bounceRate)}%` },
    { label: 'Unsubscribed', value: `${String(h.unsubscribeRate)}%` },
    { label: 'Opened', value: h.openRate === null ? 'Not measured' : `${String(h.openRate)}%` },
  ];
  return (
    <Card
      title="Email health, last 30 days"
      actions={<Badge tone={verdict.tone}>{say(verdict.label)}</Badge>}
    >
      <div className="kpis" aria-label="Email health">
        {numbers.map((n) => (
          <div className="kpi" key={n.label}>
            <span className="kpi-label">{n.label}</span>
            <strong className="kpi-value">{n.value}</strong>
          </div>
        ))}
      </div>
      {h.verdict === 'too_few' ? (
        <p className="muted">SAM can judge this once you have sent 50 marketing emails.</p>
      ) : null}
      {h.advice.map((a) => (
        <p key={a}>{a}</p>
      ))}
    </Card>
  );
}

export function ContactPicker({
  value,
  onChange,
  label = 'Person',
}: {
  value: string;
  onChange: (id: string) => void;
  label?: string;
}) {
  const [search, setSearch] = useState('');
  const list = useLoad<Page<Contact>>('contacts', {
    limit: 50,
    ...(search.trim() === '' ? {} : { search: search.trim() }),
  });
  return (
    <div className="row">
      <input
        type="search"
        aria-label={`Find ${label.toLowerCase()}`}
        placeholder="Search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
      />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        <option value="">Choose…</option>
        {list.data?.items.map((c) => (
          <option key={c.id} value={c.id}>
            {personName(c)} {c.email === null ? '' : `<${c.email}>`}
          </option>
        ))}
      </select>
    </div>
  );
}

export function EmailPage({ id, can }: { id: string; can: Can }) {
  const fields = useTemplateFields();
  const t = useLoad<Template>('template', { id });
  const lists = useLoad<Segment[]>('segments');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [contactId, setContactId] = useState('');
  const [extras, setExtras] = useState<Extras>(NO_EXTRAS);
  const [segmentId, setSegmentId] = useState('');
  const [sendAt, setSendAt] = useState('');
  const [subjects, setSubjects] = useState<string[]>([]);
  const [bestTime, setBestTime] = useState(false);
  const [testPercent, setTestPercent] = useState(20);
  const [pickAfterHours, setPickAfterHours] = useState(4);
  const [campaignId, setCampaignId] = useState('');
  const campaigns = useLoad<{ id: string; name: string }[]>(can('campaigns') ? 'campaigns' : null);
  const [about, setAbout] = useState<About>({});
  const [preview, setPreview] = useState<{
    subject: string;
    text: string;
    to: string;
    deal: { name: string } | null;
    ticket: { name: string } | null;
    problem: string | null;
  } | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const action = useAction();
  if (t.error !== null) return <ErrorNote error={t.error} />;
  if (t.data === null) return <Loading what="email" />;
  const tpl = t.data;
  const tested = subjects.map((x) => x.trim()).filter((x) => x !== '');
  const winner = tested.length > 0 && testPercent < 100;
  return (
    <>
      <Header title={tpl.name}>
        {can('updateTemplate') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('deleteTemplate') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete the email "${tpl.name}"?`}
            run={() => call('deleteTemplate', { id })}
            done={() => {
              go('/emails');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/emails">← All emails</a>
      </p>
      {tpl.kind === 'marketing' ? (
        <ApprovalBar key={tpl.updatedAt} kind="email" id={id} updatedAt={tpl.updatedAt} can={can} />
      ) : null}
      {editing ? (
        <Card title="Edit email">
          <SpecForm
            specs={fields.specs}
            initial={{
              name: tpl.name,
              kind: tpl.kind,
              subject: tpl.subject,
              topic: tpl.topic ?? '',
            }}
            submit="Save email"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (patch) => {
              await call('updateTemplate', {
                id,
                patch: {
                  ...patch,
                  ...(fields.topics.length === 0 ? {} : { topic: patch.topic ?? null }),
                  body: draft ?? tpl.body,
                },
              });
              setEditing(false);
              setDraft(null);
              t.reload();
            }}
          >
            <EmailDesigner body={tpl.body} onChange={setDraft} />
            <FieldHelp />
          </SpecForm>
        </Card>
      ) : (
        <Card title={`Subject: ${tpl.subject}`}>
          <EmailView body={tpl.body} />
        </Card>
      )}
      <div className="grid2">
        <Card title="Preview and send to one person">
          <ContactPicker
            value={contactId}
            onChange={(v) => {
              setContactId(v);
              setPreview(null);
              setResult(null);
              setAbout({});
              // Files are the person's own, so they don't carry over to someone else.
              setExtras({ ...extras, fileIds: [] });
            }}
          />
          {contactId !== '' && can('sendEmail') ? (
            <SendExtras contactId={contactId} value={extras} can={can} onChange={setExtras} />
          ) : null}
          {contactId !== '' && usesRecords(tpl) ? (
            <AboutPicker
              key={contactId}
              contactId={contactId}
              value={about}
              onChange={(v) => {
                setAbout(v);
                setPreview(null);
              }}
            />
          ) : null}
          <div className="row">
            <button
              type="button"
              disabled={contactId === '' || action.busy}
              onClick={() => {
                void action.run(async () => {
                  setPreview(await call('previewEmail', { templateId: id, contactId, ...about }));
                });
              }}
            >
              Preview
            </button>
            {can('sendEmail') ? (
              <button
                type="button"
                className="primary"
                disabled={contactId === '' || action.busy}
                onClick={() => {
                  void action.run(async () => {
                    const m = await call<{ status: string; statusReason: string | null }>(
                      'sendEmail',
                      { templateId: id, contactId, ...about, ...extraArgs(extras) },
                    );
                    setExtras(NO_EXTRAS);
                    setResult(
                      m.status === 'sent'
                        ? m.statusReason === null
                          ? 'Sent.'
                          : `Sent. ${m.statusReason}`
                        : `Not sent: ${m.statusReason ?? m.status}`.replaceAll('_', ' '),
                    );
                  });
                }}
              >
                Send now
              </button>
            ) : null}
          </div>
          {preview === null ? null : (
            <div className="preview" aria-label="Email preview">
              <p>
                <strong>To:</strong> {preview.to}
                <br />
                <strong>Subject:</strong> {preview.subject}
              </p>
              <p className="pre">{preview.text}</p>
              <UsedNote used={preview} />
            </div>
          )}
        </Card>
        {can('emailCheck') ? (
          <EmailCheckCard key={tpl.updatedAt} templateId={id} can={can} />
        ) : null}
        <TemplateFilesCard
          templateId={id}
          marketing={tpl.kind === 'marketing'}
          can={can}
          onChange={t.reload}
        />
        <Card title="Send to a list">
          {lists.data === null || lists.data.length === 0 ? (
            <Empty>
              Make a list under <a href="#/lists">Contacts &gt; Lists</a> first.
            </Empty>
          ) : (
            <>
              <Field label="List">
                <select
                  aria-label="List"
                  value={segmentId}
                  onChange={(e) => {
                    setSegmentId(e.target.value);
                    setResult(null);
                  }}
                >
                  <option value="">Choose…</option>
                  {lists.data.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.size ?? 0})
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Send at (leave empty to send now)">
                <input
                  type="datetime-local"
                  value={sendAt}
                  onChange={(e) => {
                    setSendAt(e.target.value);
                  }}
                />
              </Field>
              {(campaigns.data ?? []).length === 0 ? null : (
                <Field label="Campaign (optional)">
                  <select
                    value={campaignId}
                    onChange={(e) => {
                      setCampaignId(e.target.value);
                    }}
                  >
                    <option value="">None</option>
                    {(campaigns.data ?? []).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              <SubjectLines value={subjects} onChange={setSubjects} />
              {tested.length === 0 ? null : (
                <div className="row">
                  <Field label="Test on % of the list">
                    <select
                      value={testPercent}
                      onChange={(e) => {
                        setTestPercent(Number(e.target.value));
                      }}
                    >
                      {[10, 20, 30, 40, 50, 100].map((n) => (
                        <option key={n} value={n}>
                          {n === 100 ? 'Everyone (an equal share each)' : `${String(n)}%`}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {testPercent === 100 ? null : (
                    <Field label="Send the winner after (hours)">
                      <input
                        type="number"
                        min="1"
                        max="72"
                        value={pickAfterHours}
                        onChange={(e) => {
                          setPickAfterHours(Number(e.target.value));
                        }}
                      />
                    </Field>
                  )}
                </div>
              )}
              {tested.length === 0 || segmentId === '' ? null : (
                <TestPlan
                  lines={tested.length + 1}
                  size={lists.data.find((l) => l.id === segmentId)?.size ?? 0}
                  percent={testPercent}
                  hours={pickAfterHours}
                />
              )}
              {can('bestTimes') ? (
                <BestTime
                  segmentId={segmentId}
                  value={bestTime}
                  onChange={setBestTime}
                  blocked={winner}
                />
              ) : null}
              {can('checkAddresses') ? (
                <p>
                  <a href="#/email-check">Check the addresses first</a>
                </p>
              ) : null}
              <p className="muted">
                SAM sends at your hourly limit and skips anyone who hasn't agreed to marketing or
                has unsubscribed.
              </p>
              {can('sendCampaign') ? (
                <button
                  type="button"
                  className="primary"
                  disabled={segmentId === '' || action.busy}
                  onClick={() => {
                    const at = sendAt === '' ? null : typedTime(sendAt);
                    if (
                      !window.confirm(
                        at === null
                          ? 'Send this email to everyone in the list?'
                          : `Send this email to everyone in the list on ${when(at)}?`,
                      )
                    )
                      return;
                    void action.run(async () => {
                      const r = await call<{ enrolled: number; skipped: number }>('sendCampaign', {
                        templateId: id,
                        segmentId,
                        ...(at === null ? {} : { sendAt: at }),
                        ...(campaignId === '' ? {} : { campaignId }),
                        ...(tested.length === 0
                          ? {}
                          : { subjects: tested, testPercent, pickAfterHours }),
                        ...(bestTime && !winner ? { bestTime } : {}),
                      });
                      const who = `${String(r.enrolled)} ${r.enrolled === 1 ? 'person' : 'people'}${r.skipped > 0 ? ` (${String(r.skipped)} skipped)` : ''}`;
                      setResult(
                        at === null
                          ? `Sending to ${who}. Follow it under Automations.`
                          : `Planned for ${when(at)} to ${who}. Follow it under Automations.`,
                      );
                    });
                  }}
                >
                  Send to list
                </button>
              ) : null}
            </>
          )}
        </Card>
      </div>
      {preview !== null && can('inboxPreview') ? (
        <InboxPreviewCard key={contactId} templateId={id} contactId={contactId} about={about} />
      ) : null}
      {result === null ? null : <p role="status">{result}</p>}
      <ErrorNote error={action.error} />
      {/* Shown again after each send, so the new one is counted. */}
      <EmailResultsCard key={result ?? ''} id={id} />
      {tpl.kind === 'marketing' && can('sendAgain') ? <SendAgainCard id={id} /> : null}
    </>
  );
}

interface EmailResults {
  sent: number;
  notSent: number;
  opened: number;
  clicked: number;
  replied: number;
  bounced: number;
  unsubscribed: number;
  rates: Record<'opened' | 'clicked' | 'replied' | 'bounced' | 'unsubscribed', number>;
  links: { url: string; people: number }[];
  subjects: { subject: string; sent: number; opened: number; openRate: number }[];
  subjectTest: SubjectVerdict | null;
  robots: RobotCounts;
  recipients: {
    messageId: string;
    contactId: string | null;
    name: string;
    status: string;
    reason: string | null;
    sentAt: string | null;
    opened: boolean;
    clicked: boolean;
    replied: boolean;
    bounced: boolean;
    unsubscribed: boolean;
  }[];
}

/** A second try, with a new subject line, for the people who didn't open the email. */
function SendAgainCard({ id }: { id: string }) {
  const [subject, setSubject] = useState('');
  const [people, setPeople] = useState<number | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const who = (n: number) => `${String(n)} ${n === 1 ? 'person' : 'people'}`;
  return (
    <Card title="Send again to people who didn't open it">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSent(null);
          void run(async () => {
            const r = await call<{ people: number }>('unopenedCount', { templateId: id });
            setPeople(r.people);
          });
        }}
      >
        <Field label="New subject line">
          <input
            required
            maxLength={300}
            value={subject}
            onChange={(e) => {
              setSubject(e.target.value);
            }}
          />
        </Field>
        <p className="muted">
          It goes once to people who got this email at least a day ago and didn't open, click or
          reply. Some mail apps hide opens, so a few of them may have read it.
        </p>
        <button type="submit" disabled={busy}>
          See how many people
        </button>
      </form>
      {people === null ? null : (
        <div className="row">
          <p role="status">
            {people === 0 ? 'Nobody to send it to right now.' : `It would go to ${who(people)}.`}
          </p>
          {people === 0 ? null : (
            <button
              type="button"
              className="primary"
              disabled={busy || subject.trim() === ''}
              onClick={() => {
                if (!window.confirm(`Send this email again to ${who(people)}?`)) return;
                void run(async () => {
                  const r = await call<{ enrolled: number }>('sendAgain', {
                    templateId: id,
                    subject: subject.trim(),
                  });
                  setPeople(null);
                  setSent(`Sending again to ${who(r.enrolled)}. Follow it under Automations.`);
                });
              }}
            >
              Send again
            </button>
          )}
        </div>
      )}
      {sent === null ? null : <p role="status">{sent}</p>}
      <ErrorNote error={error} />
    </Card>
  );
}

const OUTCOMES = ['opened', 'clicked', 'replied', 'bounced', 'unsubscribed'] as const;

/** How the email did: sent, opened, clicked and so on, per link and per person. */
function EmailResultsCard({ id }: { id: string }) {
  const r = useLoad<EmailResults>('emailResults', { id });
  if (r.data === null) return <ErrorNote error={r.error} />;
  const res = r.data;
  if (res.sent === 0 && res.notSent === 0) {
    return (
      <Card title="Results">
        <Empty>No results yet. They appear here once this email has been sent.</Empty>
      </Card>
    );
  }
  return (
    <Card title="Results">
      <div className="kpis" aria-label="Email results">
        <div className="kpi">
          <span className="kpi-label">Sent</span>
          <strong className="kpi-value">{res.sent}</strong>
          {res.notSent > 0 ? <span className="muted">{res.notSent} not sent</span> : null}
        </div>
        {OUTCOMES.map((o) => (
          <div className="kpi" key={o}>
            <span className="kpi-label">{say(o.charAt(0).toUpperCase() + o.slice(1))}</span>
            <strong className="kpi-value">{res[o]}</strong>
            <span className="muted">{res.rates[o]}%</span>
          </div>
        ))}
      </div>
      <RobotNote robots={res.robots} />
      {res.subjects.length === 0 ? null : (
        <table>
          <caption>Subject lines tested</caption>
          <thead>
            <tr>
              <th>Subject</th>
              <th>Sent</th>
              <th>Opened</th>
            </tr>
          </thead>
          <tbody>
            {res.subjects.map((x) => (
              <tr key={x.subject}>
                <td>{x.subject}</td>
                <td>{x.sent}</td>
                <td>
                  {x.opened} ({x.openRate}%)
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <SubjectTestNote test={res.subjectTest} />
      {res.links.length === 0 ? null : (
        <table>
          <caption>Links clicked</caption>
          <thead>
            <tr>
              <th>Link</th>
              <th>People</th>
            </tr>
          </thead>
          <tbody>
            {res.links.map((l) => (
              <tr key={l.url}>
                <td>{l.url}</td>
                <td>{l.people}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <table>
        <caption>Who it went to</caption>
        <thead>
          <tr>
            <th>Person</th>
            <th>Sent</th>
            <th>What they did</th>
          </tr>
        </thead>
        <tbody>
          {res.recipients.map((p) => {
            const did = OUTCOMES.filter((o) => p[o]);
            return (
              <tr key={p.messageId}>
                <td>
                  {p.contactId === null ? (
                    p.name
                  ) : (
                    <a href={`#/contacts/${p.contactId}`}>{p.name}</a>
                  )}
                </td>
                <td>
                  {p.status === 'sent' && p.sentAt !== null
                    ? when(p.sentAt)
                    : `Not sent: ${p.reason ?? p.status}`}
                </td>
                <td>{did.length === 0 ? '—' : did.join(', ')}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}

// ---------------------------------------------------------------- Forms

interface FormField {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  options?: string[];
  saveTo?: string;
  /** Added to what the contact's field already says. */
  addTo?: boolean;
  /** Starts a new page of the form. */
  newPage?: boolean;
  /** Asked only when an earlier question has this answer. */
  showIf?: { field: string; is: string };
}

interface Form extends FormRules {
  id: string;
  name: string;
  fields: FormField[];
  consentLabel: string | null;
  doubleOptIn: boolean;
  submitLabel: string;
  thankYou: string;
  updatedAt: string;
  archivedAt: string | null;
  popup: FormPopup | null;
  price: FormPrice | null;
}

const FORM_TYPES = Object.keys(ANSWER_NAMES);
const hasChoices = (type: string) => type === 'select' || type === 'choices';
const SAVE_TO: Record<string, string> = {
  email: 'email',
  phone: 'phone',
};

const answersOf = (f: FormField): string[] =>
  f.type === 'checkbox' ? ['yes', 'no'] : hasChoices(f.type) ? (f.options ?? []) : [];

const keyOf = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'f_$1')
    .slice(0, 39) || 'field';

/** "Only ask this if an earlier question has this answer." */
function AskWhen({
  index,
  field,
  earlier,
  onChange,
}: {
  index: number;
  field: FormField;
  earlier: FormField[];
  onChange: (showIf: FormField['showIf']) => void;
}) {
  const now = field.showIf;
  const choices = earlier.flatMap((q) => answersOf(q).map((is) => ({ field: q.key, is, q })));
  if (now === undefined && (choices.length === 0 || field.saveTo === 'email')) return null;
  const at = choices.findIndex((c) => c.field === now?.field && c.is === now.is);
  return (
    <select
      aria-label={`Ask when ${String(index + 1)}`}
      value={now === undefined ? '' : String(at)}
      onChange={(e) => {
        const c = e.target.value === '' ? undefined : choices[Number(e.target.value)];
        onChange(c === undefined ? undefined : { field: c.field, is: c.is });
      }}
    >
      <option value="">Always ask</option>
      {now !== undefined && at === -1 ? (
        <option value="-1">The answer “{now.is}” is gone: choose again</option>
      ) : null}
      {choices.map((c, i) => (
        <option key={`${c.field}=${c.is}`} value={i}>
          Only if “{c.q.label}” is {c.is}
        </option>
      ))}
    </select>
  );
}

function FormEditor({
  initial,
  onSave,
  onCancel,
}: {
  initial?: Form;
  onSave: (form: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [address, setAddress] = useState(initial?.id ?? '');
  const [fields, setFields] = useState<FormField[]>(
    initial?.fields ?? [
      { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
      { key: 'first_name', label: 'First name', type: 'text', saveTo: 'firstName' },
    ],
  );
  const [consent, setConsent] = useState(initial?.consentLabel ?? 'Yes, send me news and offers');
  const [confirmEmail, setConfirmEmail] = useState(initial?.doubleOptIn ?? false);
  const [submit, setSubmit] = useState(initial?.submitLabel ?? 'Send');
  const [thanks, setThanks] = useState(initial?.thankYou ?? 'Thank you! We will be in touch.');
  const [rules, setRules] = useState<FormRules>({
    closeAfter: initial?.closeAfter ?? null,
    closeOn: initial?.closeOn ?? null,
    closedMessage: initial?.closedMessage ?? null,
    deal: initial?.deal ?? null,
  });
  const [price, setPrice] = useState(initial?.price ?? null);
  const { busy, error, run } = useAction();
  const change = (i: number, patch: Partial<FormField>) => {
    const was = fields[i]?.key;
    const { key } = patch;
    if (key !== undefined && price !== null) {
      setPrice({
        ...price,
        parts: price.parts.map((p) => (p.field === was ? { ...p, field: key } : p)),
      });
    }
    setFields(
      fields.map((f, j) =>
        j === i
          ? { ...f, ...patch }
          : // Questions that wait for this one follow it to its new name.
            patch.key !== undefined && f.showIf?.field === was && f.showIf !== undefined
            ? { ...f, showIf: { ...f.showIf, field: patch.key } }
            : f,
      ),
    );
  };
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          onSave({
            ...(initial === undefined ? { id: address || keyOf(name).replaceAll('_', '-') } : {}),
            name,
            fields: fields.map((f) => ({
              key: f.key,
              label: f.label,
              type: f.type,
              ...(f.required === true ? { required: true } : {}),
              ...(hasChoices(f.type) ? { options: f.options ?? [] } : {}),
              ...(f.saveTo === undefined || f.saveTo === '' ? {} : { saveTo: f.saveTo }),
              ...(f.addTo === true && f.saveTo?.startsWith('custom.') === true
                ? { addTo: true }
                : {}),
              ...(f.newPage === true ? { newPage: true } : {}),
              ...(f.showIf === undefined ? {} : { showIf: f.showIf }),
            })),
            ...(consent.trim() === '' ? {} : { consentLabel: consent }),
            doubleOptIn: confirmEmail,
            submitLabel: submit,
            thankYou: thanks,
            ...rules,
            price: cleanPrice(price, fields),
          }),
        );
      }}
    >
      <Field label="Form name">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      {initial === undefined ? (
        <Field label="Web address name (optional)">
          <input
            placeholder="newsletter"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value.toLowerCase());
            }}
          />
        </Field>
      ) : null}
      <div className="wide">
        <strong>Questions</strong>
        {fields.map((f, i) => (
          <div className="row filter-row" key={i}>
            <input
              aria-label={`Question ${String(i + 1)}`}
              required
              value={f.label}
              onChange={(e) => {
                change(i, {
                  label: e.target.value,
                  ...(initial?.fields.some((x) => x.key === f.key) === true
                    ? {}
                    : { key: keyOf(e.target.value) }),
                });
              }}
            />
            <select
              aria-label={`Answer type ${String(i + 1)}`}
              value={f.type}
              onChange={(e) => {
                change(i, {
                  type: e.target.value,
                  ...(SAVE_TO[e.target.value] === undefined
                    ? {}
                    : { saveTo: SAVE_TO[e.target.value] }),
                  ...(e.target.value === 'file' ? { saveTo: '', addTo: false } : {}),
                });
              }}
            >
              {FORM_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ANSWER_NAMES[t]}
                </option>
              ))}
            </select>
            {hasChoices(f.type) ? (
              <ChoicesInput
                label={`Choices ${String(i + 1)}`}
                options={f.options ?? []}
                onChange={(options) => {
                  change(i, { options });
                }}
              />
            ) : null}
            {f.type === 'file' ? (
              <span className="muted">Saved with the person’s files</span>
            ) : (
              <SaveAnswer
                label={`Save answer ${String(i + 1)}`}
                type={f.type}
                value={f.saveTo ?? ''}
                onChange={(saveTo) => {
                  change(i, { saveTo });
                }}
              />
            )}
            {f.saveTo?.startsWith('custom.') === true ? (
              <label className="check">
                <input
                  type="checkbox"
                  checked={f.addTo === true}
                  onChange={(e) => {
                    change(i, { addTo: e.target.checked });
                  }}
                />
                Add to earlier answers
              </label>
            ) : null}
            <label className="check">
              <input
                type="checkbox"
                checked={f.required === true}
                onChange={(e) => {
                  change(i, { required: e.target.checked });
                }}
              />
              Required
            </label>
            {i === 0 ? null : (
              <label className="check">
                <input
                  type="checkbox"
                  checked={f.newPage === true}
                  onChange={(e) => {
                    change(i, { newPage: e.target.checked });
                  }}
                />
                Start a new page here
              </label>
            )}
            <AskWhen
              index={i}
              field={f}
              earlier={fields.slice(0, i)}
              onChange={(showIf) => {
                setFields(
                  fields.map((x, j) => {
                    if (j !== i) return x;
                    const { showIf: _old, ...rest } = x;
                    return showIf === undefined ? rest : { ...rest, showIf };
                  }),
                );
              }}
            />
            {fields.length > 1 ? (
              <button
                type="button"
                aria-label={`Remove question ${String(i + 1)}`}
                onClick={() => {
                  setFields(
                    fields.flatMap((x, j) => {
                      if (j === i) return [];
                      const { showIf, ...rest } = x;
                      return showIf?.field === f.key ? [rest] : [x];
                    }),
                  );
                }}
              >
                ✕
              </button>
            ) : null}
          </div>
        ))}
        <button
          type="button"
          onClick={() => {
            setFields([
              ...fields,
              { key: `q${String(fields.length + 1)}`, label: '', type: 'text' },
            ]);
          }}
        >
          Add a question
        </button>
      </div>
      <Field label="Permission box (leave empty for none)">
        <input
          value={consent}
          onChange={(e) => {
            setConsent(e.target.value);
          }}
        />
      </Field>
      <label className="check">
        <input
          type="checkbox"
          checked={confirmEmail}
          onChange={(e) => {
            setConfirmEmail(e.target.checked);
          }}
        />
        Ask people to confirm their email (they get an email with a link, and only get marketing
        emails after they click it)
      </label>
      <Field label="Button text">
        <input
          value={submit}
          onChange={(e) => {
            setSubmit(e.target.value);
          }}
        />
      </Field>
      <Field label="Thank-you message">
        <input
          value={thanks}
          onChange={(e) => {
            setThanks(e.target.value);
          }}
        />
      </Field>
      <FormRulesFields value={rules} onChange={setRules} />
      <FormPriceFields value={price} fields={fields} onChange={setPrice} />
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save form
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function Forms({ can }: { can: Can }) {
  const list = useLoad<Form[]>('forms', { includeArchived: true });
  const [adding, setAdding] = useState(false);
  const folders = useFolders('form', can);
  return (
    <>
      <Header title="Forms">
        {can('createForm') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New form
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="forms" can={can} />
      {can('heldEntries') ? <HeldEntriesCard can={can} /> : null}
      {adding ? (
        <Card title="New form">
          <FormEditor
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (form) => {
              const f = await call<Form>('createForm', { form });
              go(`/forms/${f.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {folders.bar}
      {list.data === null ? (
        <Loading what="forms" />
      ) : list.data.length === 0 ? (
        <Empty>No forms yet. A form on your website adds people to SAM by itself.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Form</th>
              <th>Questions</th>
              <th>Changed</th>
              {folders.used ? <th>Folder</th> : null}
            </tr>
          </thead>
          <tbody>
            {folders.shown(list.data).map((f) => (
              <tr key={f.id}>
                <td>
                  <a href={`#/forms/${f.id}`}>{f.name}</a>{' '}
                  {f.archivedAt === null ? null : <Badge tone="warn">archived</Badge>}
                </td>
                <td>{f.fields.map((x) => x.label).join(', ')}</td>
                <td>{day(f.updatedAt)}</td>
                {folders.used ? <td>{folders.cell(f.id, f.name)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {can('blockedSenders') ? (
        <div style={{ marginTop: 16 }}>
          <BlockedSendersCard can={can} />
        </div>
      ) : null}
    </>
  );
}

export function FormPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    form: Form;
    state: FormState;
    address: string | null;
    embed: string | null;
    popupCode: string | null;
    takesFiles: boolean;
  }>('form', { id });
  const [editing, setEditing] = useState(false);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="form" />;
  const { form, state, address, embed } = data.data;
  return (
    <>
      <Header title={form.name}>
        {can('updateForm') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('archiveForm') ? (
          <ActionButton
            label={form.archivedAt === null ? 'Archive' : 'Restore'}
            run={() => call('archiveForm', { id, archived: form.archivedAt === null })}
            done={data.reload}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/forms">← All forms</a>
      </p>
      <FormStateLine state={state} />
      {editing ? (
        <Card title="Edit form">
          <FormEditor
            initial={form}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await call('updateForm', { id, patch });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : (
        <Card title="Questions">
          <ol>
            {form.fields.map((f) => (
              <li key={f.key}>
                {f.label} <span className="muted">({ANSWER_NAMES[f.type] ?? f.type})</span>{' '}
                {f.newPage === true ? <Badge>new page</Badge> : null}{' '}
                {f.required === true ? <Badge>required</Badge> : null}
                {f.showIf === undefined ? null : (
                  <span className="muted">
                    {' '}
                    only if “{form.fields.find((q) => q.key === f.showIf?.field)?.label}” is{' '}
                    {f.showIf.is}
                  </span>
                )}
              </li>
            ))}
          </ol>
          {form.consentLabel === null ? null : (
            <p className="muted">
              Permission box: “{form.consentLabel}”
              {form.doubleOptIn ? ' · people confirm by email first' : ''}
            </p>
          )}
          {form.fields.some((f) => f.type === 'file') ? (
            <FormFilesNote takesFiles={data.data.takesFiles} />
          ) : null}
          <p className="muted">After sending: “{form.thankYou}”</p>
        </Card>
      )}
      {can('onlinePay') && form.archivedAt === null ? (
        <OnlinePayCard target={{ formId: form.id }} can={can} />
      ) : null}
      <Card title="Put it on your website">
        {address === null || embed === null ? (
          <p>
            Connect the website relay, or set the tracking link address in{' '}
            <a href="#/settings">Settings</a>, and SAM gives you the code to paste here.
          </p>
        ) : (
          <>
            <CopyBox label="Form address" value={address} />
            <Field label="Code to paste into your website">
              <textarea readOnly rows={6} value={embed} />
            </Field>
          </>
        )}
        <p className="muted">
          Each answer creates or updates the person, and starts any automation that begins with “A
          form is sent”.
        </p>
      </Card>
      {form.archivedAt === null ? (
        <FormPopupCard
          key={form.updatedAt}
          id={id}
          formName={form.name}
          popup={form.popup}
          code={data.data.popupCode}
          can={can}
          reload={data.reload}
        />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- Landing pages

type Block =
  | { type: 'heading'; text: string; size?: 'large' | 'medium' }
  | { type: 'text'; text: string }
  | { type: 'image'; url: string; alt: string }
  | { type: 'button'; label: string; url: string }
  | { type: 'list'; items: string[] }
  | { type: 'form'; formId: string }
  | { type: 'booking'; slug: string; label?: string }
  | { type: 'divider' }
  | RichBlock;

interface LandingPage {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  blocks: Block[];
  accent: string;
  published: boolean;
  publishedAt: string | null;
  updatedAt: string;
  url?: string | null;
  stats?: { views: number; signUps: number; conversion: number };
}

const BLOCK_NAMES: Record<Block['type'], string> = {
  heading: 'Heading',
  text: 'Text',
  image: 'Picture',
  button: 'Button',
  list: 'Bullet list',
  form: 'Form',
  booking: 'Booking button',
  divider: 'Line',
  ...RICH_NAMES,
};

function newBlock(type: Block['type']): Block {
  if (Object.hasOwn(RICH_NAMES, type)) return newRichBlock(type as RichBlock['type']);
  switch (type) {
    case 'heading':
      return { type, text: '' };
    case 'text':
      return { type, text: '' };
    case 'image':
      return { type, url: 'https://', alt: '' };
    case 'button':
      return { type, label: '', url: 'https://' };
    case 'list':
      return { type, items: [] };
    case 'form':
      return { type, formId: '' };
    case 'booking':
      return { type, slug: '' };
    default:
      return { type: 'divider' };
  }
}

function BlockEditor({
  block,
  index,
  forms,
  onChange,
}: {
  block: Block;
  index: number;
  forms: Form[];
  onChange: (b: Block) => void;
}) {
  const n = String(index + 1);
  if (isRich(block)) return <RichBlockEditor block={block} index={index} onChange={onChange} />;
  switch (block.type) {
    case 'heading':
    case 'text':
      return block.type === 'heading' ? (
        <input
          aria-label={`Heading ${n}`}
          required
          value={block.text}
          onChange={(e) => {
            onChange({ ...block, text: e.target.value });
          }}
        />
      ) : (
        <textarea
          aria-label={`Text ${n}`}
          required
          rows={3}
          value={block.text}
          onChange={(e) => {
            onChange({ ...block, text: e.target.value });
          }}
        />
      );
    case 'image':
      return (
        <>
          <input
            aria-label={`Picture address ${n}`}
            type="url"
            required
            value={block.url}
            onChange={(e) => {
              onChange({ ...block, url: e.target.value });
            }}
          />
          <input
            aria-label={`Picture description ${n}`}
            placeholder="What the picture shows"
            value={block.alt}
            onChange={(e) => {
              onChange({ ...block, alt: e.target.value });
            }}
          />
        </>
      );
    case 'button':
      return (
        <>
          <input
            aria-label={`Button text ${n}`}
            required
            value={block.label}
            onChange={(e) => {
              onChange({ ...block, label: e.target.value });
            }}
          />
          <input
            aria-label={`Button link ${n}`}
            type="url"
            required
            value={block.url}
            onChange={(e) => {
              onChange({ ...block, url: e.target.value });
            }}
          />
        </>
      );
    case 'list':
      return (
        <textarea
          aria-label={`List items ${n}`}
          placeholder="One item per line"
          rows={3}
          required
          value={block.items.join('\n')}
          onChange={(e) => {
            onChange({ ...block, items: e.target.value.split('\n') });
          }}
        />
      );
    case 'form':
      return (
        <select
          aria-label={`Form ${n}`}
          required
          value={block.formId}
          onChange={(e) => {
            onChange({ ...block, formId: e.target.value });
          }}
        >
          <option value="">Choose a form…</option>
          {forms.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      );
    case 'booking':
      return (
        <input
          aria-label={`Booking page ${n}`}
          placeholder="intro-call"
          required
          value={block.slug}
          onChange={(e) => {
            onChange({ ...block, slug: e.target.value });
          }}
        />
      );
    default:
      return <span className="muted">A dividing line</span>;
  }
}

function PageEditor({
  initial,
  onSave,
  onCancel,
  versionOnly = false,
}: {
  initial?: LandingPage;
  /** The second version of a page test: only a title and the content of its own. */
  versionOnly?: boolean;
  onSave: (page: Record<string, unknown>) => Promise<unknown>;
  onCancel: () => void;
}) {
  const forms = useLoad<Form[]>('forms');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [accent, setAccent] = useState(initial?.accent ?? '#1f6f5c');
  const [blocks, setBlocks] = useState<Block[]>(
    initial?.blocks ?? [
      { type: 'heading', text: '', size: 'large' },
      { type: 'text', text: '' },
    ],
  );
  const [adding, setAdding] = useState<Block['type']>('button');
  const { busy, error, run } = useAction();
  const move = (i: number, by: number) => {
    const next = [...blocks];
    const [b] = next.splice(i, 1);
    if (b === undefined) return;
    next.splice(Math.max(0, Math.min(next.length, i + by)), 0, b);
    setBlocks(next);
  };
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          onSave({
            title,
            description: description.trim() === '' ? null : description,
            accent,
            blocks: blocks.map((b) =>
              b.type === 'list'
                ? { ...b, items: b.items.map((x) => x.trim()).filter((x) => x !== '') }
                : b,
            ),
          }),
        );
      }}
    >
      <Field label="Page title">
        <input
          required
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
          }}
        />
      </Field>
      {versionOnly ? null : (
        <>
          <Field label="Short description (for search and sharing)">
            <input
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
              }}
            />
          </Field>
          <Field label="Button colour">
            <input
              type="color"
              value={accent}
              onChange={(e) => {
                setAccent(e.target.value);
              }}
            />
          </Field>
        </>
      )}
      <div className="wide">
        <strong>Page content</strong>
        {blocks.map((b, i) => (
          <div className="row filter-row block-row" key={i}>
            <span className="muted block-kind">{BLOCK_NAMES[b.type]}</span>
            <BlockEditor
              block={b}
              index={i}
              forms={forms.data ?? []}
              onChange={(nb) => {
                setBlocks(blocks.map((x, j) => (j === i ? nb : x)));
              }}
            />
            <button
              type="button"
              aria-label={`Move up ${String(i + 1)}`}
              onClick={() => {
                move(i, -1);
              }}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={`Move down ${String(i + 1)}`}
              onClick={() => {
                move(i, 1);
              }}
            >
              ↓
            </button>
            <button
              type="button"
              aria-label={`Remove block ${String(i + 1)}`}
              onClick={() => {
                setBlocks(blocks.filter((_, j) => j !== i));
              }}
            >
              ✕
            </button>
          </div>
        ))}
        <div className="row">
          <select
            aria-label="Block to add"
            value={adding}
            onChange={(e) => {
              setAdding(e.target.value as Block['type']);
            }}
          >
            {Object.entries(BLOCK_NAMES).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              setBlocks([...blocks, newBlock(adding)]);
            }}
          >
            Add block
          </button>
        </div>
      </div>
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {versionOnly ? 'Start the test' : 'Save page'}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function LandingPages({ can }: { can: Can }) {
  const list = useLoad<LandingPage[]>('landingPages');
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState(false);
  const folders = useFolders('page', can);
  return (
    <>
      <Header title="Landing pages">
        {can('createLandingPage') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New page
          </button>
        ) : null}
        {can('pageFromWords') ? (
          <button
            type="button"
            onClick={() => {
              setAsking(true);
            }}
          >
            Write a page with AI
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="pages" can={can} />
      {asking ? (
        <PageFromWords
          onClose={() => {
            setAsking(false);
            list.reload();
          }}
        />
      ) : null}
      {adding ? (
        <Card title="New page">
          <PageEditor
            onCancel={() => {
              setAdding(false);
            }}
            onSave={async (page) => {
              const p = await call<LandingPage>('createLandingPage', { page });
              go(`/pages/${p.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {folders.bar}
      {list.data === null ? (
        <Loading what="pages" />
      ) : list.data.length === 0 ? (
        <Empty>No pages yet. A page with a form turns visitors into contacts.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Page</th>
              <th>State</th>
              <th>Visits</th>
              <th>Sign-ups</th>
              {folders.used ? <th>Folder</th> : null}
            </tr>
          </thead>
          <tbody>
            {folders.shown(list.data).map((p) => (
              <tr key={p.id}>
                <td>
                  <a href={`#/pages/${p.id}`}>{p.title}</a> <span className="muted">/{p.slug}</span>
                </td>
                <td>
                  <Badge tone={p.published ? 'good' : 'plain'}>
                    {p.published ? 'live' : 'draft'}
                  </Badge>
                </td>
                <td>{p.stats?.views ?? 0}</td>
                <td>
                  {p.stats?.signUps ?? 0}{' '}
                  <span className="muted">({Math.round((p.stats?.conversion ?? 0) * 100)}%)</span>
                </td>
                {folders.used ? <td>{folders.cell(p.id, p.title)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function LandingPageView({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    page: LandingPage;
    url: string | null;
    stats: {
      views: number;
      signUps: number;
      conversion: number;
      bySource: { source: string; views: number }[];
    };
    html: string;
    tests: PageTest[];
    seo: { score: number; checks: { key: string; ok: boolean; says: string }[] };
  }>('landingPage', { id });
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="page" />;
  const { page, url, stats, html, seo, tests } = data.data;
  return (
    <>
      <Header title={page.title}>
        <Badge tone={page.published ? 'good' : 'plain'}>{page.published ? 'live' : 'draft'}</Badge>
        {can('updateLandingPage') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('publishLandingPage') ? (
          <ActionButton
            primary={!page.published}
            label={page.published ? 'Unpublish' : 'Publish'}
            run={async () => {
              const r = await call<{ live: boolean }>('publishLandingPage', {
                id,
                published: !page.published,
              });
              setNote(
                r.live
                  ? 'Updated on the internet.'
                  : 'Saved. It goes on the internet once the website relay is connected.',
              );
            }}
            done={data.reload}
          />
        ) : null}
        {can('deleteLandingPage') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete the page "${page.title}"?`}
            run={() => call('deleteLandingPage', { id })}
            done={() => {
              go('/pages');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/pages">← All pages</a>
      </p>
      {note === null ? null : <p role="status">{note}</p>}
      <ApprovalBar key={page.updatedAt} kind="page" id={id} updatedAt={page.updatedAt} can={can} />
      {editing ? (
        <Card title="Edit page">
          <PageEditor
            initial={page}
            onCancel={() => {
              setEditing(false);
            }}
            onSave={async (patch) => {
              await call('updateLandingPage', { id, patch });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : null}
      <div className="grid2">
        <Card title="Results">
          <p>
            {stats.views} visits · {stats.signUps} sign-ups · {Math.round(stats.conversion * 100)}%
          </p>
          {stats.bySource.length > 0 ? (
            <ul className="plain">
              {stats.bySource.map((s) => (
                <li key={s.source}>
                  {s.source}: {s.views}
                </li>
              ))}
            </ul>
          ) : null}
          {url === null ? (
            <p className="muted">The page's address appears once the website relay is connected.</p>
          ) : (
            <CopyBox label="Page address" value={url} />
          )}
          <p className="muted">
            Add ?utm_source=facebook to links to see where visitors come from.
          </p>
        </Card>
        <Card title="Preview">
          <iframe title="Page preview" className="page-preview" sandbox="" srcDoc={html} />
        </Card>
      </div>
      <PageTestCard
        id={id}
        tests={tests}
        can={can}
        reload={data.reload}
        editor={(close) => (
          <PageEditor
            versionOnly
            initial={page}
            onCancel={close}
            onSave={async ({ title, blocks }) => {
              await call('startPageTest', { id, version: { title, blocks } });
              close();
              data.reload();
            }}
          />
        )}
      />
      <Card title={`SEO check: ${seo.score} out of 100`}>
        <ul className="plain" aria-label="SEO check">
          {seo.checks.map((c) => (
            <li key={c.key}>
              <Badge tone={c.ok ? 'good' : 'warn'}>{c.ok ? 'good' : 'fix'}</Badge> {c.says}
            </li>
          ))}
        </ul>
        <p className="muted">
          Make a tracking link for this page under <a href="#/links">Tracking links</a> to see which
          posts bring visitors.
        </p>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- Campaigns

interface Campaign {
  id: string;
  name: string;
  tag: string;
  costCents: number;
  startsOn: string | null;
  endsOn: string | null;
  notes: string | null;
}

interface CampaignResults {
  links: number;
  visits: number;
  signUps: number;
  emailsSent: number;
  opened: number;
  clicked: number;
  people: number;
  dealsWon: number;
  revenueCents: number;
  costCents: number;
  roi: number | null;
  currency: string;
}

const CAMPAIGN_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Campaign name', required: true },
  { key: 'tag', label: 'Tag for its links (made from the name if empty)' },
  { key: 'cost', label: 'What it cost', type: 'number' },
  { key: 'startsOn', label: 'Starts', type: 'date' },
  { key: 'endsOn', label: 'Ends', type: 'date' },
  { key: 'notes', label: 'Notes', type: 'textarea', wide: true },
];

/** The form's values as a campaign: the cost in cents, and empty dates cleared. */
function campaignValues(v: Record<string, unknown>, editing: boolean): Record<string, unknown> {
  const { cost, ...rest } = v;
  const out: Record<string, unknown> = { ...rest };
  if (typeof cost === 'number') out.costCents = Math.round(cost * 100);
  if (editing) {
    for (const k of ['startsOn', 'endsOn', 'notes']) out[k] ??= null;
    delete out.tag;
  }
  return out;
}

const roiText = (r: CampaignResults) =>
  r.roi === null ? '—' : `${r.roi > 0 ? '+' : ''}${String(r.roi)}%`;

export function Campaigns({ can }: { can: Can }) {
  const list = useLoad<(Campaign & { results: CampaignResults })[]>('campaigns');
  const [adding, setAdding] = useState(false);
  const [planning, setPlanning] = useState(false);
  return (
    <>
      <Header title="Campaigns">
        {can('createCampaign') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New campaign
          </button>
        ) : null}
        {can('createPlannedCampaign') ? (
          <button
            type="button"
            onClick={() => {
              setPlanning(true);
            }}
          >
            Plan with AI
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="campaigns" can={can} />
      <p className="muted">
        A campaign gathers the links, pages and emails of one push, so you can see who it reached,
        the deals it won and whether it paid for itself.
      </p>
      {planning ? (
        <PlanCampaign
          onCancel={() => {
            setPlanning(false);
          }}
        />
      ) : null}
      {adding ? (
        <Card title="New campaign">
          <SpecForm
            specs={CAMPAIGN_FIELDS}
            submit="Create campaign"
            onCancel={() => {
              setAdding(false);
            }}
            onSubmit={async (v) => {
              const c = await call<Campaign>('createCampaign', {
                campaign: campaignValues(v, false),
              });
              go(`/campaigns/${c.id}`);
            }}
          />
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="campaigns" />
      ) : list.data.length === 0 ? (
        <Empty>No campaigns yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Campaign</th>
              <th>Dates</th>
              <th>People</th>
              <th>Sign-ups</th>
              <th>Deals won</th>
              <th>Revenue</th>
              <th>Cost</th>
              <th>Return</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((c) => (
              <tr key={c.id}>
                <td>
                  <a href={`#/campaigns/${c.id}`}>{c.name}</a>
                </td>
                <td>
                  {c.startsOn ?? '…'} – {c.endsOn ?? '…'}
                </td>
                <td>{c.results.people}</td>
                <td>{c.results.signUps}</td>
                <td>{c.results.dealsWon}</td>
                <td>{money(c.results.revenueCents, c.results.currency)}</td>
                <td>{money(c.costCents, c.results.currency)}</td>
                <td>{roiText(c.results)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function CampaignPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    campaign: Campaign;
    workflows: { id: string; name: string; status: string }[];
    results: CampaignResults;
    social: CampaignPosts;
  }>('campaign', { id });
  const flows = useLoad<{ id: string; name: string }[]>(
    can('setCampaignWorkflow') ? 'workflows' : null,
  );
  const [editing, setEditing] = useState(false);
  const [workflowId, setWorkflowId] = useState('');
  const action = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="campaign" />;
  const { campaign: c, workflows, results: r } = data.data;
  const inIt = new Set(workflows.map((w) => w.id));
  const stat = (label: string, value: string | number) => (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{value}</strong>
    </div>
  );
  return (
    <>
      <Header title={c.name}>
        {can('updateCampaign') ? (
          <button
            type="button"
            onClick={() => {
              setEditing(!editing);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('deleteCampaign') ? (
          <ActionButton
            label="Delete"
            confirm={`Delete the campaign "${c.name}"? Its links, pages and emails stay.`}
            run={() => call('deleteCampaign', { id })}
            done={() => {
              go('/campaigns');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/campaigns">← All campaigns</a>
      </p>
      {editing ? (
        <Card title="Edit campaign">
          <SpecForm
            specs={CAMPAIGN_FIELDS.filter((f) => f.key !== 'tag')}
            initial={{
              name: c.name,
              cost: String(c.costCents / 100),
              startsOn: c.startsOn ?? '',
              endsOn: c.endsOn ?? '',
              notes: c.notes ?? '',
            }}
            submit="Save campaign"
            onCancel={() => {
              setEditing(false);
            }}
            onSubmit={async (v) => {
              await call('updateCampaign', { id, patch: campaignValues(v, true) });
              setEditing(false);
              data.reload();
            }}
          />
        </Card>
      ) : null}
      <Card title="Results">
        <div className="kpis" aria-label="Campaign results">
          {stat('People reached', r.people)}
          {stat('Visits', r.visits)}
          {stat('Sign-ups', r.signUps)}
          {stat('Emails sent', r.emailsSent)}
          {stat('Opened', r.opened)}
          {stat('Clicked', r.clicked)}
          {stat('Deals won', r.dealsWon)}
          {stat('Revenue', money(r.revenueCents, r.currency))}
          {stat('Cost', money(r.costCents, r.currency))}
          {stat('Return', roiText(r))}
        </div>
        <p className="muted">
          Deals count when they are won after the campaign first reached the person.
        </p>
      </Card>
      <CampaignMeaning id={id} />
      <CampaignSocialCard social={data.data.social} />
      <div className="grid2">
        <Card title="Links">
          <p>
            {r.links} tracking link{r.links === 1 ? '' : 's'} use the tag <code>{c.tag}</code>.
          </p>
          <p className="muted">
            Use <strong>{c.tag}</strong> as the campaign when you{' '}
            <a href="#/links">make a tracking link</a>. Visits and sign-ups through those links
            count here.
          </p>
        </Card>
        <Card title="Automations and email sends">
          {workflows.length === 0 ? (
            <p className="muted">
              None yet. Choose this campaign when you send an email to a list.
            </p>
          ) : (
            <ul className="plain">
              {workflows.map((w) => (
                <li key={w.id} className="row">
                  <a href={`#/automations/${w.id}`}>{w.name}</a>{' '}
                  <Badge tone={w.status === 'active' ? 'good' : 'plain'}>{say(w.status)}</Badge>
                  {can('setCampaignWorkflow') ? (
                    <ActionButton
                      label={`Take out: ${w.name}`}
                      run={() =>
                        call('setCampaignWorkflow', { id, workflowId: w.id, inCampaign: false })
                      }
                      done={data.reload}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {can('setCampaignWorkflow') && flows.data !== null ? (
            <div className="row">
              <select
                aria-label="Automation to add"
                value={workflowId}
                onChange={(e) => {
                  setWorkflowId(e.target.value);
                }}
              >
                <option value="">Choose an automation…</option>
                {flows.data
                  .filter((w) => !inIt.has(w.id))
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                disabled={workflowId === '' || action.busy}
                onClick={() => {
                  void action.run(async () => {
                    await call('setCampaignWorkflow', { id, workflowId, inCampaign: true });
                    setWorkflowId('');
                    data.reload();
                  });
                }}
              >
                Add to campaign
              </button>
            </div>
          ) : null}
          <ErrorNote error={action.error} />
        </Card>
      </div>
      {c.notes === null ? null : (
        <Card title="Notes">
          <p>{c.notes}</p>
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Tracking links

interface TrackingLink {
  id: string;
  name: string;
  source: string;
  medium: string;
  campaign: string;
  link: string;
  visits: number;
  signUps: number;
}

const LINK_FIELDS: FieldSpec[] = [
  { key: 'url', label: 'Page address', type: 'url', required: true, wide: true },
  { key: 'source', label: 'Source (where it goes, e.g. facebook)', required: true },
  {
    key: 'medium',
    label: 'Medium',
    type: 'select',
    required: true,
    options: opt(['social', 'email', 'paid', 'referral', 'print', 'qr', 'sms']),
  },
  { key: 'campaign', label: 'Campaign (e.g. spring-sale)', required: true },
  { key: 'content', label: 'Content (optional, tells two links apart)' },
  { key: 'name', label: 'Name (optional)' },
];

export function TrackingLinks({ can }: { can: Can }) {
  const list = useLoad<TrackingLink[]>('trackingLinks');
  const [made, setMade] = useState<TrackingLink | null>(null);
  return (
    <>
      <Header title="Tracking links" />
      <MarketingTabs current="links" can={can} />
      <p className="muted">
        Tag the links you share so SAM can tell which post, email or flyer brought each visit and
        sign-up.
      </p>
      {can('createTrackingLink') ? (
        <Card title="Make a tracking link">
          <SpecForm
            specs={LINK_FIELDS}
            initial={{ medium: 'social' }}
            submit="Make link"
            onSubmit={async (link) => {
              setMade(await call<TrackingLink>('createTrackingLink', { link }));
              list.reload();
            }}
          />
          {made === null ? null : <CopyBox label="Link to share" value={made.link} />}
        </Card>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="links" />
      ) : list.data.length === 0 ? (
        <Empty>No tracking links yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Link</th>
              <th>Source</th>
              <th>Campaign</th>
              <th>Visits</th>
              <th>Sign-ups</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((l) => (
              <tr key={l.id}>
                <td>
                  <a href={l.link} target="_blank" rel="noreferrer">
                    {l.name}
                  </a>
                </td>
                <td>
                  {l.source} <span className="muted">({l.medium})</span>
                </td>
                <td>{l.campaign}</td>
                <td>{l.visits}</td>
                <td>{l.signUps}</td>
                <td>
                  {can('deleteTrackingLink') ? (
                    <ActionButton
                      label={`Remove link: ${l.name}`}
                      run={() => call('deleteTrackingLink', { id: l.id })}
                      done={list.reload}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Surveys

interface SurveyResults {
  responses: number;
  average: number | null;
  nps?: number | null;
  promoters?: number;
  passives?: number;
  detractors?: number;
  satisfied?: number | null;
}

export function Surveys({ can }: { can: Can }) {
  const results = useLoad<{ csat: SurveyResults; nps: SurveyResults }>('surveyResults');
  const [contactId, setContactId] = useState('');
  const [kind, setKind] = useState('csat');
  const [sent, setSent] = useState<string | null>(null);
  const action = useAction();
  return (
    <>
      <Header title="Surveys" />
      <MarketingTabs current="surveys" can={can} />
      <ErrorNote error={results.error} />
      {results.data === null ? (
        <Loading what="results" />
      ) : (
        <div className="grid2">
          <Card title="Customer satisfaction (CSAT)">
            <p className="big-number">
              {results.data.csat.satisfied === null || results.data.csat.satisfied === undefined
                ? '—'
                : `${String(Math.round(results.data.csat.satisfied))}%`}
            </p>
            <p className="muted">
              satisfied (4 or 5 out of 5), from {results.data.csat.responses} answers
            </p>
          </Card>
          <Card title="Would recommend (NPS)">
            <p className="big-number">{results.data.nps.nps ?? '—'}</p>
            <p className="muted">
              {results.data.nps.promoters ?? 0} promoters, {results.data.nps.passives ?? 0}{' '}
              passives, {results.data.nps.detractors ?? 0} detractors ({results.data.nps.responses}{' '}
              answers)
            </p>
          </Card>
        </div>
      )}
      {can('ownSurveys') ? <OwnSurveysCard can={can} /> : null}
      {can('sendSurvey') ? (
        <Card title="Ask someone now">
          <ContactPicker value={contactId} onChange={setContactId} />
          <Field label="Question">
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
              }}
            >
              {opt(['csat', 'nps'], (v) =>
                v === 'csat' ? 'How satisfied were you? (1-5)' : 'Would you recommend us? (0-10)',
              ).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </Field>
          <button
            type="button"
            className="primary"
            disabled={contactId === '' || action.busy}
            onClick={() => {
              void action.run(async () => {
                const m = await call<{ status: string; statusReason: string | null }>(
                  'sendSurvey',
                  {
                    contactId,
                    survey: kind,
                  },
                );
                setSent(
                  m.status === 'sent' ? 'Survey sent.' : `Not sent: ${m.statusReason ?? m.status}`,
                );
              });
            }}
          >
            Send survey
          </button>
          {sent === null ? null : <p role="status">{sent}</p>}
          <ErrorNote error={action.error} />
          <p className="muted">
            Automations can also send surveys, e.g. a day after a ticket is solved.
          </p>
        </Card>
      ) : null}
    </>
  );
}

/** On a contact's page: the emails sent to them, and sending one now. */
/** Codes like "hard_bounce" as words; sentences stay as they are. */
const reasonText = (r: string) => (/^[a-z_]+$/.test(r) ? r.replaceAll('_', ' ') : r);

export function ContactEmails({
  contactId,
  can,
  onFile,
}: {
  contactId: string;
  can: Can;
  /** Called when a file was added to the person here. */
  onFile: () => void;
}) {
  const messages = useLoad<
    {
      id: string;
      channel: string;
      subject: string | null;
      status: string;
      statusReason: string | null;
      cc: string[];
      bcc: string[];
      attachments: string[];
      dealId: string | null;
      ticketId: string | null;
      createdAt: string;
    }[]
  >('messages', { contactId });
  const [extras, setExtras] = useState<Extras>(NO_EXTRAS);
  const templates = useLoad<Template[]>('templates');
  const [templateId, setTemplateId] = useState('');
  const [about, setAbout] = useState<About>({});
  const used = messages.data?.some((m) => m.dealId !== null || m.ticketId !== null) === true;
  const records = useLoad<Record<'deals' | 'tickets', { id: string; name: string }[]>>(
    used ? 'emailRecords' : null,
    { contactId },
  );
  const nameOf = (id: string | null) =>
    [...(records.data?.deals ?? []), ...(records.data?.tickets ?? [])].find((x) => x.id === id)
      ?.name;
  const [text, setText] = useState('');
  const [via, setVia] = useState<'sms' | 'whatsapp'>('sms');
  const [marketing, setMarketing] = useState(false);
  const action = useAction();
  return (
    <Card title="Emails and texts">
      {can('sendEmail') && templates.data !== null && templates.data.length > 0 ? (
        <>
          <div className="row">
            <select
              aria-label="Email to send"
              value={templateId}
              onChange={(e) => {
                setTemplateId(e.target.value);
              }}
            >
              <option value="">Choose an email…</option>
              {templates.data.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={templateId === '' || action.busy}
              onClick={() => {
                void action
                  .run(() =>
                    call('sendEmail', { templateId, contactId, ...about, ...extraArgs(extras) }),
                  )
                  .then((ok) => {
                    if (ok) {
                      setExtras(NO_EXTRAS);
                      setAbout({});
                    }
                    messages.reload();
                  });
              }}
            >
              Send email
            </button>
          </div>
          {usesRecords(templates.data.find((t) => t.id === templateId)) ? (
            <AboutPicker contactId={contactId} value={about} onChange={setAbout} />
          ) : null}
          <SendExtras
            contactId={contactId}
            value={extras}
            can={can}
            onChange={setExtras}
            onFile={onFile}
          />
        </>
      ) : null}
      {can('sendText') ? (
        <form
          className="text-form"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() =>
                call('sendText', {
                  contactId,
                  text,
                  via,
                  ...(marketing ? { marketing: true } : {}),
                }),
              )
              .then((ok) => {
                if (ok) setText('');
                messages.reload();
              });
          }}
        >
          <textarea
            aria-label="Text message"
            rows={2}
            maxLength={1600}
            placeholder="Write a text… ({{firstName}} works here too)"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
            }}
          />
          <div className="row">
            <select
              aria-label="Send by"
              value={via}
              onChange={(e) => {
                setVia(e.target.value === 'whatsapp' ? 'whatsapp' : 'sms');
              }}
            >
              <option value="sms">SMS</option>
              <option value="whatsapp">WhatsApp</option>
            </select>
            <label className="check">
              <input
                type="checkbox"
                checked={marketing}
                onChange={(e) => {
                  setMarketing(e.target.checked);
                }}
              />
              Marketing (needs their OK, adds "Reply STOP")
            </label>
            <button type="submit" disabled={text.trim() === '' || action.busy}>
              Send text
            </button>
          </div>
        </form>
      ) : null}
      <ErrorNote error={action.error ?? messages.error} />
      {messages.data === null || messages.data.length === 0 ? (
        <Empty>Nothing sent yet.</Empty>
      ) : (
        <ul className="plain">
          {messages.data.map((m) => (
            <li key={m.id}>
              <span className="muted">{when(m.createdAt)}</span>{' '}
              {m.channel === 'sms' ? 'Text' : 'Email'} {m.subject ?? ''}{' '}
              <Badge tone={m.status === 'sent' ? 'good' : m.status === 'failed' ? 'bad' : 'plain'}>
                {m.status}
              </Badge>{' '}
              {m.statusReason === null ? null : (
                <span className="muted">{reasonText(m.statusReason)}</span>
              )}
              {[m.dealId, m.ticketId]
                .map(nameOf)
                .filter((n) => n !== undefined)
                .map((n) => (
                  <span key={n} className="muted">
                    {' '}
                    about {n}
                  </span>
                ))}
              {m.cc.length + m.bcc.length + m.attachments.length === 0 ? null : (
                <div className="muted small">
                  {[
                    m.cc.length === 0 ? null : `Copied to ${m.cc.join(', ')}`,
                    m.bcc.length === 0 ? null : `Hidden copy to ${m.bcc.join(', ')}`,
                    m.attachments.length === 0 ? null : `With ${m.attachments.join(', ')}`,
                  ]
                    .filter((x) => x !== null)
                    .join(' · ')}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

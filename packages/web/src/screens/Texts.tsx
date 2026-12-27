import { UsTextsNote } from './UsTexts.js';
import { useEffect, useState } from 'react';
import { AiDraftButton } from './AiDraft.js';
import { call, money, when } from '../api.js';
import { ActionButton } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  go,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { ContactPicker, MarketingTabs } from './Marketing.js';
import { base64 } from './RecordCards.js';
import { SnippetPicker } from './Snippets.js';

type Can = (op: string) => boolean;
type Via = 'sms' | 'whatsapp';

interface Chosen {
  id: string;
  name: string;
  language: string;
  body: string;
  variables: Record<string, string>;
}
interface Template extends Chosen {
  status: string;
  category: string | null;
}
interface Campaign {
  id: string;
  name: string;
  via: Via;
  body: string;
  template: Chosen | null;
  segmentId: string | null;
  segmentName: string | null;
  minAge: number | null;
  asksAge: boolean;
  status: 'draft' | 'sending' | 'paused' | 'stopped' | 'done';
  problem: string | null;
  startedBy: string | null;
  createdAt: string;
  startedAt: string | null;
}
interface Counted {
  reason: string;
  people: number;
}
interface Preview {
  people: number;
  willGet: number;
  blocked: Counted[];
  example: { name: string; text: string } | null;
  length: number;
  parts: number;
  unicode: boolean;
  units: number;
  costCents: number | null;
  currency: string;
  waitsUntil: string | null;
  noOptOut: boolean;
}
interface Results {
  people: number;
  waiting: number;
  sent: number;
  delivered: number;
  undelivered: number;
  replied: number;
  stopped: number;
  skipped: Counted[];
  failed: Counted[];
}
interface Overview {
  campaigns: Campaign[];
  prices: { sms: number | null; whatsapp: number | null };
  connected: boolean;
  keepsBirthDates: boolean;
}

const VIA = { sms: 'Text', whatsapp: 'WhatsApp' } as const;
const STATUS = {
  draft: ['Draft', 'plain'],
  sending: ['Sending', 'warn'],
  paused: ['Paused', 'bad'],
  stopped: ['Stopped', 'plain'],
  done: ['Sent', 'good'],
} as const;
const people = (n: number) => (n === 1 ? '1 person' : `${String(n)} people`);
const sentence = (s: string) =>
  (s.charAt(0).toUpperCase() + s.slice(1)).replace('sms marketing', 'marketing by text');

/** Texts and WhatsApp messages to a whole list. */
export function TextCampaigns({ can }: { can: Can }) {
  const data = useLoad<Overview>('textCampaigns');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Header title="Texts">
        {can('saveTextCampaign') && !adding ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setAdding(true);
            }}
          >
            New text
          </button>
        ) : null}
      </Header>
      <MarketingTabs current="texts" can={can} />
      <ErrorNote error={data.error} />
      {adding ? (
        <Card title="New text">
          <CampaignForm
            can={can}
            saved={(c) => {
              go(`/texts/${c.id}`);
            }}
            cancel={() => {
              setAdding(false);
            }}
          />
        </Card>
      ) : null}
      {data.data === null ? (
        data.error === null ? (
          <Loading what="texts" />
        ) : null
      ) : (
        <>
          <UsTextsNote />
          {data.data.connected ? null : (
            <p className="muted">
              Texts are sent through your own Twilio account. You can write one now, and connect
              Twilio in <a href="#/settings">Settings</a> before you send it.
            </p>
          )}
          {data.data.campaigns.length === 0 ? (
            <Empty>
              No texts to a list yet. Only people who agreed to texts get one, never at night, and
              everyone can reply STOP.
            </Empty>
          ) : (
            <Card title="Texts to a list">
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>To</th>
                      <th>Sent as</th>
                      <th>Status</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.campaigns.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <a href={`#/texts/${c.id}`}>{c.name}</a>
                        </td>
                        <td>{c.segmentName ?? 'A list that was deleted'}</td>
                        <td>{VIA[c.via]}</td>
                        <td>
                          <Badge tone={STATUS[c.status][1]}>{STATUS[c.status][0]}</Badge>
                        </td>
                        <td>{when(c.startedAt ?? c.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
          {can('saveTextPrices') ? <Prices prices={data.data.prices} saved={data.reload} /> : null}
          {can('keepBirthDates') ? <BirthDates on={data.data.keepsBirthDates} /> : null}
        </>
      )}
    </>
  );
}

function Prices({ prices, saved }: { prices: Overview['prices']; saved: () => void }) {
  const [sms, setSms] = useState(prices.sms === null ? '' : String(prices.sms));
  const [whatsapp, setWhatsapp] = useState(prices.whatsapp === null ? '' : String(prices.whatsapp));
  const price = (v: string) => (v.trim() === '' ? null : Number(v));
  return (
    <Card title="What a text costs you">
      <p className="muted">
        Twilio charges you for each text. Fill in your price (it is on your Twilio account) and SAM
        works out what a list costs before you send.
      </p>
      <div className="row">
        <Field label="One part of a text">
          <input
            type="number"
            min="0"
            step="any"
            value={sms}
            onChange={(e) => {
              setSms(e.target.value);
            }}
          />
        </Field>
        <Field label="One WhatsApp message">
          <input
            type="number"
            min="0"
            step="any"
            value={whatsapp}
            onChange={(e) => {
              setWhatsapp(e.target.value);
            }}
          />
        </Field>
        <ActionButton
          label="Save prices"
          run={() =>
            call('saveTextPrices', { prices: { sms: price(sms), whatsapp: price(whatsapp) } })
          }
          done={saved}
        />
      </div>
    </Card>
  );
}

function BirthDates({ on }: { on: boolean }) {
  const [kept, setKept] = useState(on);
  const { error, run } = useAction();
  return (
    <Card title="Age checks">
      <p className="muted">
        When someone answers an age question, SAM keeps what they confirmed, their words and the
        time. A date of birth is only used to work out their age, and is not kept.
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={kept}
          onChange={(e) => {
            const next = e.target.checked;
            setKept(next);
            void run(() => call('keepBirthDates', { on: next })).then((ok) => {
              if (!ok) setKept(!next);
            });
          }}
        />
        Keep dates of birth too (only if you really need them)
      </label>
      {kept ? (
        <p className="muted small">Turning this off also removes the dates that were kept.</p>
      ) : null}
      <ErrorNote error={error} />
    </Card>
  );
}

function CampaignForm({
  can,
  campaign,
  saved,
  cancel,
}: {
  can: Can;
  campaign?: Campaign;
  saved: (c: Campaign) => void;
  cancel: () => void;
}) {
  const lists = useLoad<{ id: string; name: string }[]>('segments');
  const [name, setName] = useState(campaign?.name ?? '');
  const [via, setVia] = useState<Via>(campaign?.via ?? 'sms');
  const [segmentId, setSegmentId] = useState(campaign?.segmentId ?? '');
  const [body, setBody] = useState(campaign?.via === 'sms' ? campaign.body : '');
  const [template, setTemplate] = useState<Chosen | null>(campaign?.template ?? null);
  const [age, setAge] = useState(campaign?.minAge == null ? '' : campaign.asksAge ? 'ask' : 'only');
  const [minAge, setMinAge] = useState(String(campaign?.minAge ?? 18));
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          saved(
            await call<Campaign>('saveTextCampaign', {
              ...(campaign === undefined ? {} : { id: campaign.id }),
              campaign: {
                name,
                via,
                segmentId,
                ...(via === 'sms'
                  ? age === 'ask' && body.trim() === ''
                    ? {}
                    : { body }
                  : template === null
                    ? {}
                    : { template }),
                ...(age === '' ? {} : { minAge: Number(minAge), asksAge: age === 'ask' }),
              },
            }),
          );
        });
      }}
    >
      <Field label="Name (only you see it)">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      <Field label="Who gets it">
        <select
          required
          value={segmentId}
          onChange={(e) => {
            setSegmentId(e.target.value);
          }}
        >
          <option value="">Choose a list…</option>
          {(lists.data ?? []).map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Send as">
        <select
          value={via}
          onChange={(e) => {
            setVia(e.target.value === 'whatsapp' ? 'whatsapp' : 'sms');
            if (age === 'ask') setAge('');
          }}
        >
          <option value="sms">Text message</option>
          <option value="whatsapp">WhatsApp</option>
        </select>
      </Field>
      <Field label="Is it about something with an age limit?">
        <select
          value={age}
          onChange={(e) => {
            setAge(e.target.value);
          }}
        >
          <option value="">No</option>
          <option value="only">Yes: only people who confirmed their age</option>
          {via === 'sms' ? <option value="ask">Ask the list their age first</option> : null}
        </select>
      </Field>
      {age === '' ? null : (
        <Field label="Youngest age">
          <input
            type="number"
            required
            min="13"
            max="25"
            value={minAge}
            onChange={(e) => {
              setMinAge(e.target.value);
            }}
          />
        </Field>
      )}
      {via === 'sms' ? (
        <div className="wide">
          <Field label={age === 'ask' ? 'Your question (empty: SAM writes it)' : 'Your text'}>
            <textarea
              rows={4}
              maxLength={1600}
              required={age !== 'ask'}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button
              type="button"
              className="link"
              onClick={() => {
                setBody(`${body}{{firstName}}`);
              }}
            >
              Add their first name
            </button>
            <SnippetPicker
              can={can}
              contactId={null}
              onPick={(t) => {
                setBody(body.trim() === '' ? t : `${body.trimEnd()}\n${t}`);
              }}
            />
          </div>
          <p className="muted small">
            SAM adds “Reply STOP to opt out”. The next page shows how long it is and what it costs.
          </p>
        </div>
      ) : (
        <TemplatePicker value={template} onChange={setTemplate} />
      )}
      <ErrorNote error={error ?? lists.error} />
      <div className="row">
        <button
          type="submit"
          className="primary"
          disabled={busy || (via === 'whatsapp' && template === null)}
        >
          Save and check
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const GAPS = [
  ['{{firstName}}', 'Their first name'],
  ['{{lastName}}', 'Their last name'],
  ['{{company}}', 'Their company'],
] as const;

/** WhatsApp only lets a business write first with words WhatsApp approved. */
function TemplatePicker({
  value,
  onChange,
}: {
  value: Chosen | null;
  onChange: (t: Chosen | null) => void;
}) {
  const [list, setList] = useState<Template[] | null>(null);
  const { error, run } = useAction();
  useEffect(() => {
    void run(async () => {
      setList(await call<Template[]>('whatsappTemplates'));
    });
  }, [run]);
  const usable = (list ?? []).filter((t) => t.status === 'approved');
  const refused = (list ?? []).length - usable.length;
  return (
    <div className="wide">
      <p className="muted small">
        WhatsApp only allows approved words to people who did not write to you in the last day. You
        make templates in your Twilio account, and WhatsApp approves them there.
      </p>
      <ErrorNote error={error} />
      {list === null ? (
        error === null ? (
          <Loading what="your templates" />
        ) : null
      ) : usable.length === 0 ? (
        <Empty>Your Twilio account has no approved WhatsApp template yet.</Empty>
      ) : (
        <Field label="Approved template">
          <select
            value={value?.id ?? ''}
            onChange={(e) => {
              const t = usable.find((x) => x.id === e.target.value);
              onChange(
                t === undefined
                  ? null
                  : {
                      id: t.id,
                      name: t.name,
                      language: t.language,
                      body: t.body,
                      variables: t.variables,
                    },
              );
            }}
          >
            <option value="">Choose…</option>
            {usable.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name.replaceAll('_', ' ')} ({t.language})
              </option>
            ))}
          </select>
        </Field>
      )}
      {refused === 0 ? null : (
        <p className="muted small">
          {refused === 1 ? '1 other is' : `${String(refused)} others are`} not approved, so not
          shown.
        </p>
      )}
      {value === null ? null : (
        <>
          <p className="pre text-bubble">{value.body}</p>
          {Object.entries(value.variables).map(([gap, filled]) => (
            <Field key={gap} label={`What goes in gap ${gap}`}>
              <input
                list="template-gaps"
                required
                value={filled}
                onChange={(e) => {
                  onChange({ ...value, variables: { ...value.variables, [gap]: e.target.value } });
                }}
              />
            </Field>
          ))}
          <datalist id="template-gaps">
            {GAPS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </datalist>
        </>
      )}
    </div>
  );
}

export function TextCampaignPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{ campaign: Campaign; preview: Preview | null; results: Results | null }>(
    'textCampaign',
    { id },
  );
  const [editing, setEditing] = useState(false);
  const sending = data.data?.campaign.status === 'sending';
  const { reload } = data;
  useEffect(() => {
    if (!sending) return;
    const timer = setInterval(reload, 5000);
    return () => {
      clearInterval(timer);
    };
  }, [sending, reload]);
  if (data.data === null) {
    return data.error === null ? <Loading what="text" /> : <ErrorNote error={data.error} />;
  }
  const { campaign: c, preview, results } = data.data;
  const change = (what: string, label: string) => (
    <ActionButton
      label={label}
      run={() => call('changeTextCampaign', { id, what })}
      done={reload}
      {...(what === 'stop' ? { confirm: 'Stop it for good? Who did not get it yet, won’t.' } : {})}
    />
  );
  return (
    <>
      <Header title={c.name}>
        <Badge tone={STATUS[c.status][1]}>{STATUS[c.status][0]}</Badge>
        {can('changeTextCampaign') && c.status === 'sending' ? change('pause', 'Pause') : null}
        {can('changeTextCampaign') && c.status === 'paused' ? change('resume', 'Go on') : null}
        {can('changeTextCampaign') && (c.status === 'sending' || c.status === 'paused')
          ? change('stop', 'Stop')
          : null}
        {can('saveTextCampaign') && c.status === 'draft' && !editing ? (
          <button
            type="button"
            onClick={() => {
              setEditing(true);
            }}
          >
            Edit
          </button>
        ) : null}
        {can('deleteTextCampaign') && c.status !== 'sending' && c.status !== 'paused' ? (
          <ActionButton
            label="Delete"
            confirm="Delete this text and its results?"
            run={() => call('deleteTextCampaign', { id })}
            done={() => {
              go('/texts');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/texts">← Texts</a>
        {` · ${VIA[c.via]} to ${c.segmentName ?? 'a list that was deleted'}`}
        {c.minAge === null
          ? ''
          : c.asksAge
            ? ` · asks if they are ${String(c.minAge)} or over`
            : ` · only people who confirmed being ${String(c.minAge)} or over`}
        {c.startedAt === null
          ? ''
          : ` · started ${when(c.startedAt)}${c.startedBy === null ? '' : ` by ${c.startedBy}`}`}
      </p>
      {c.problem === null ? null : (
        <p className="error" role="alert">
          SAM paused this, because five in a row went wrong: {c.problem}
        </p>
      )}
      <ErrorNote error={data.error} />
      {editing ? (
        <Card title="Edit">
          <CampaignForm
            can={can}
            campaign={c}
            saved={() => {
              setEditing(false);
              reload();
            }}
            cancel={() => {
              setEditing(false);
            }}
          />
        </Card>
      ) : preview !== null ? (
        <PreviewCards campaign={c} preview={preview} can={can} started={reload} />
      ) : null}
      {results === null ? null : <ResultCards campaign={c} results={results} />}
    </>
  );
}

function Reasons({ list }: { list: Counted[] }) {
  return (
    <ul>
      {list.map((r) => (
        <li key={r.reason}>
          {people(r.people)}: {sentence(r.reason)}
        </li>
      ))}
    </ul>
  );
}

function PreviewCards({
  campaign: c,
  preview: p,
  can,
  started,
}: {
  campaign: Campaign;
  preview: Preview;
  can: Can;
  started: () => void;
}) {
  const cost = p.costCents === null ? null : money(p.costCents, p.currency);
  return (
    <>
      <Card title="Check before you send">
        <p>
          <strong>{people(p.willGet)}</strong> of the {p.people} in the list will get it.
        </p>
        {p.blocked.length === 0 ? null : (
          <>
            <p>These won’t:</p>
            <Reasons list={p.blocked} />
          </>
        )}
        {c.via === 'sms' && p.length > 0 ? (
          <p>
            The longest one has {p.length} characters and is sent as{' '}
            {p.parts === 1 ? '1 part' : `${String(p.parts)} parts`}. Each part costs one text.
            {p.unicode
              ? ' It has an emoji or special letter, so fewer characters fit in a part.'
              : ''}
          </p>
        ) : null}
        <p>
          {cost === null ? (
            <>
              That is {p.units} {c.via === 'sms' ? 'text parts' : 'WhatsApp messages'} to pay for.
              Fill in <a href="#/texts">what one costs you</a> to see the total.
            </>
          ) : (
            <>
              About <strong>{cost}</strong> for {p.units}{' '}
              {c.via === 'sms' ? 'text parts' : 'WhatsApp messages'}, at the price you filled in.
            </>
          )}
        </p>
        {p.waitsUntil === null ? null : (
          <p>It is night for your customers now, so sending starts {when(p.waitsUntil)}.</p>
        )}
        {p.noOptOut ? (
          <p className="muted">
            This template doesn’t say how to stop. Replying STOP works anyway; a line about it in
            the template is kinder.
          </p>
        ) : null}
        {can('startTextCampaign') ? (
          <ActionButton
            primary
            label={`Send to ${people(p.willGet)}`}
            confirm={`Send this to ${people(p.willGet)}${cost === null ? '' : ` for about ${cost}`}?`}
            run={() => call('startTextCampaign', { id: c.id })}
            done={started}
          />
        ) : null}
      </Card>
      {p.example === null ? null : (
        <Card title={`What ${p.example.name} will read`}>
          <p className="pre text-bubble">{p.example.text}</p>
        </Card>
      )}
    </>
  );
}

function ResultCards({ campaign: c, results: r }: { campaign: Campaign; results: Results }) {
  const rows: [string, number][] = [
    ['In the list', r.people],
    ['Still to go', r.waiting],
    ['Sent', r.sent],
    ['Arrived on their phone', r.delivered],
    ['Did not arrive', r.undelivered],
    ['Wrote back within a week', r.replied],
    ['Asked to stop within a week', r.stopped],
  ];
  return (
    <>
      <Card title="Results">
        <table className="table">
          <tbody>
            {rows.map(([label, n]) => (
              <tr key={label}>
                <td>{label}</td>
                <td>
                  <strong>{n}</strong>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {r.sent > r.delivered + r.undelivered ? (
          <p className="muted small">
            For {people(r.sent - r.delivered - r.undelivered)} the phone company has not said yet
            whether it arrived.
          </p>
        ) : null}
        {r.replied === 0 ? null : (
          <p>
            Read the answers in the <a href="#/inbox">team inbox</a>.
          </p>
        )}
      </Card>
      {r.skipped.length === 0 ? null : (
        <Card title="Left out">
          <Reasons list={r.skipped} />
        </Card>
      )}
      {r.failed.length === 0 ? null : (
        <Card title="Went wrong">
          <Reasons list={r.failed} />
        </Card>
      )}
      <Card title="What was sent">
        <p className="pre text-bubble">{c.body}</p>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- In the team inbox

interface TextFile {
  id: string;
  messageId: string;
  name: string;
  status: 'waiting' | 'ready' | 'refused';
}
export interface TextDetails {
  files: TextFile[];
  whatsappOpenUntil: string | null;
}

/** The pictures of one message. */
export function TextPictures({ files }: { files: TextFile[] }) {
  return (
    <>
      {files.map((f) =>
        f.status === 'waiting' ? (
          <p key={f.id} className="muted small">
            A picture is on its way.
          </p>
        ) : f.status === 'refused' ? (
          <p key={f.id} className="muted small">
            They sent a file that SAM did not keep: it was not a picture or PDF, was too large, or
            has gone.
          </p>
        ) : (
          <TextPicture key={f.id} file={f} />
        ),
      )}
    </>
  );
}

function TextPicture({ file }: { file: TextFile }) {
  const data = useLoad<{ url: string; picture: boolean }>('textFile', { id: file.id });
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <p className="muted small">Loading {file.name}…</p>;
  return (
    <p>
      {data.data.picture ? (
        <img className="text-picture" src={data.data.url} alt={`Picture ${file.name}`} />
      ) : null}
      <a className="small" href={data.data.url} download={file.name}>
        Save {file.name}
      </a>
    </p>
  );
}

/** Answering a text or WhatsApp message. */
export function TextAnswer({
  id,
  via,
  can,
  contactId,
  phone,
  openUntil,
  reload,
}: {
  id: string;
  via: Via;
  can: Can;
  contactId: string | null;
  phone: string | null;
  openUntil: string | null;
  reload: () => void;
}) {
  const closed = via === 'whatsapp' && openUntil === null;
  const mayReply = can('replyToText') && phone !== null && !closed;
  const [wanted, setWanted] = useState<'reply' | 'note'>('reply');
  const kind = mayReply ? wanted : 'note';
  const [text, setText] = useState('');
  const [picture, setPicture] = useState<File | null>(null);
  const [round, setRound] = useState(0);
  const { busy, error, run } = useAction();
  const empty = text.trim() === '' && (kind === 'note' || picture === null);
  const send = (done: boolean) => {
    void run(async () => {
      if (kind === 'note') return call('addMailNote', { id, text });
      return call('replyToText', {
        id,
        reply: {
          body: text,
          done,
          ...(picture === null
            ? {}
            : { picture: { name: picture.name, data: await base64(picture) } }),
        },
      });
    }).then((ok) => {
      if (ok) {
        setText('');
        setPicture(null);
        setRound((n) => n + 1);
      }
      reload();
    });
  };
  if (!mayReply && !can('addMailNote')) return null;
  return (
    <form
      className="mail-answer"
      onSubmit={(e) => {
        e.preventDefault();
        send(false);
      }}
    >
      {closed ? (
        <p className="muted">
          WhatsApp lets you answer for 24 hours after their last message, and that has passed. When
          they write again you can answer here. You can also send them a text from their page.
        </p>
      ) : via === 'whatsapp' && openUntil !== null ? (
        <p className="muted small">You can answer until {when(openUntil)} (WhatsApp’s rule).</p>
      ) : null}
      {mayReply && can('addMailNote') ? (
        <div className="row" role="radiogroup" aria-label="What to write">
          <label className="check">
            <input
              type="radio"
              name="kind"
              checked={kind === 'reply'}
              onChange={() => {
                setWanted('reply');
              }}
            />
            {VIA[via]} to {phone}
          </label>
          <label className="check">
            <input
              type="radio"
              name="kind"
              checked={kind === 'note'}
              onChange={() => {
                setWanted('note');
              }}
            />
            Internal note
          </label>
        </div>
      ) : null}
      <textarea
        aria-label={kind === 'reply' ? 'Your answer' : 'Your note'}
        rows={3}
        maxLength={kind === 'reply' ? 1600 : undefined}
        placeholder={
          kind === 'reply'
            ? 'Write a short answer.'
            : 'Only your team sees this. Type @ and a name to tell someone.'
        }
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      {kind === 'reply' ? (
        <div className="row">
          <Field label="Picture (optional, up to 5 MB)">
            <input
              key={round}
              type="file"
              accept="image/png,image/jpeg,image/gif"
              onChange={(e) => {
                setPicture(e.target.files?.[0] ?? null);
              }}
            />
          </Field>
          <SnippetPicker
            can={can}
            contactId={contactId}
            onPick={(t) => {
              setText(text.trim() === '' ? t : `${text.trimEnd()}\n${t}`);
            }}
          />
          <AiDraftButton id={id} can={can} onDraft={setText} />
        </div>
      ) : null}
      {kind === 'reply' && picture !== null ? (
        <p className="muted small">
          The picture gets a secret link on your website for one day, so the phone company can fetch
          it.
        </p>
      ) : null}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || empty}>
          {kind === 'note' ? 'Save note' : busy ? 'Sending…' : 'Send answer'}
        </button>
        {kind === 'reply' ? (
          <button
            type="button"
            disabled={busy || empty}
            onClick={() => {
              send(true);
            }}
          >
            Send and mark as done
          </button>
        ) : null}
      </div>
    </form>
  );
}

interface Held {
  id: string;
  phone: string;
  via: Via;
  body: string;
  pictures: number;
  receivedAt: string;
}

/** Texts from numbers that no contact has. */
export function HeldTexts({ can, changed }: { can: Can; changed: () => void }) {
  const held = useLoad<Held[]>(can('keepHeldText') ? 'heldTexts' : null);
  if (held.data === null || held.data.length === 0) return null;
  return (
    <Card title="Texts from numbers you don’t know">
      <p className="muted">Say who it is, and their texts go to the inbox.</p>
      <ul className="list">
        {held.data.map((h) => (
          <HeldRow
            key={h.id}
            held={h}
            done={() => {
              held.reload();
              changed();
            }}
          />
        ))}
      </ul>
    </Card>
  );
}

function HeldRow({ held: h, done }: { held: Held; done: () => void }) {
  const [who, setWho] = useState<'new' | 'known'>('new');
  const [firstName, setFirst] = useState('');
  const [lastName, setLast] = useState('');
  const [contactId, setContact] = useState('');
  return (
    <li>
      <p>
        <strong>{h.phone}</strong>{' '}
        <span className="muted small">
          {VIA[h.via]}, {when(h.receivedAt)}
          {h.pictures === 0 ? '' : `, with ${h.pictures === 1 ? 'a picture' : 'pictures'}`}
        </span>
      </p>
      <p className="pre">{h.body === '' ? '(no text)' : h.body}</p>
      <div className="row" role="radiogroup" aria-label={`Who is ${h.phone}`}>
        <label className="check">
          <input
            type="radio"
            name={`who-${h.id}`}
            checked={who === 'new'}
            onChange={() => {
              setWho('new');
            }}
          />
          Someone new
        </label>
        <label className="check">
          <input
            type="radio"
            name={`who-${h.id}`}
            checked={who === 'known'}
            onChange={() => {
              setWho('known');
            }}
          />
          A contact I have
        </label>
      </div>
      <div className="row">
        {who === 'new' ? (
          <>
            <Field label="First name">
              <input
                value={firstName}
                onChange={(e) => {
                  setFirst(e.target.value);
                }}
              />
            </Field>
            <Field label="Last name">
              <input
                value={lastName}
                onChange={(e) => {
                  setLast(e.target.value);
                }}
              />
            </Field>
          </>
        ) : (
          <ContactPicker value={contactId} onChange={setContact} label="Contact" />
        )}
        <ActionButton
          label="Save it"
          run={() =>
            call('keepHeldText', {
              id: h.id,
              who:
                who === 'known'
                  ? { contactId }
                  : {
                      ...(firstName.trim() === '' ? {} : { firstName }),
                      ...(lastName.trim() === '' ? {} : { lastName }),
                    },
            })
          }
          done={done}
        />
        <ActionButton
          label="Throw away"
          confirm="Throw this text away?"
          run={() => call('dropHeldText', { id: h.id })}
          done={done}
        />
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- On a contact's page

interface AgeCheck {
  minAge: number;
  status: 'asked' | 'confirmed' | 'refused';
  askedAt: string | null;
  answeredAt: string | null;
  words: string | null;
  how: 'text' | 'team' | null;
  recordedBy: string | null;
  birthDate: string | null;
}

/** What someone confirmed about their age, with when and in which words. */
export function AgeCard({ contactId, can }: { contactId: string; can: Can }) {
  const data = useLoad<AgeCheck | null>('ageCheck', { contactId });
  const [adding, setAdding] = useState(false);
  const [minAge, setMinAge] = useState('18');
  const [words, setWords] = useState('');
  const { busy, error, run } = useAction();
  if (data.error !== null || (data.data === null && !can('recordAge'))) return null;
  const a = data.data;
  const save = (confirmed: boolean) => {
    void run(() =>
      call('recordAge', { contactId, age: { minAge: Number(minAge), confirmed, words } }),
    ).then((ok) => {
      if (!ok) return;
      setAdding(false);
      setWords('');
      data.reload();
    });
  };
  return (
    <Card title="Age check">
      {a === null ? (
        <Empty>Nobody asked yet. Only needed for things with an age limit.</Empty>
      ) : (
        <>
          <p>
            <Badge
              tone={a.status === 'confirmed' ? 'good' : a.status === 'refused' ? 'bad' : 'warn'}
            >
              {a.status === 'confirmed'
                ? `${String(a.minAge)} or over`
                : a.status === 'refused'
                  ? `Not ${String(a.minAge)} yet`
                  : 'Asked, no answer yet'}
            </Badge>{' '}
            {a.words === null ? null : `“${a.words}”`}
          </p>
          <p className="muted small">
            {a.answeredAt === null
              ? a.askedAt === null
                ? ''
                : `Asked by text ${when(a.askedAt)}`
              : `${a.how === 'team' ? `Noted by ${a.recordedBy ?? 'the team'}` : 'Answered by text'} ${when(a.answeredAt)}`}
          </p>
        </>
      )}
      {!can('recordAge') ? null : adding ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            save(true);
          }}
        >
          <Field label="Age that was checked">
            <input
              type="number"
              min="13"
              max="25"
              required
              value={minAge}
              onChange={(e) => {
                setMinAge(e.target.value);
              }}
            />
          </Field>
          <Field label="What they said or showed">
            <input
              required
              placeholder="Showed a driving licence"
              value={words}
              onChange={(e) => {
                setWords(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              They are old enough
            </button>
            <button
              type="button"
              disabled={busy || words.trim() === ''}
              onClick={() => {
                save(false);
              }}
            >
              They are too young
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setAdding(true);
            }}
          >
            Note an age check
          </button>
          {a !== null && can('removeAgeCheck') ? (
            <ActionButton
              label="Forget it"
              confirm="Forget what is known about their age?"
              run={() => call('removeAgeCheck', { contactId })}
              done={data.reload}
            />
          ) : null}
        </div>
      )}
    </Card>
  );
}

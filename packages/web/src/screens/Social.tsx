import { useState } from 'react';
import { call, day, saveFile, when } from '../api.js';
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
import { MarketingTabs } from './Marketing.js';

type Can = (op: string) => boolean;

type Network = 'bluesky' | 'mastodon' | 'facebook' | 'telegram';
interface Account {
  network: Network | 'instagram';
  name: string;
  inbox: boolean;
  checkedAt: string | null;
  problem: string | null;
  connectedAt: string;
}

interface Kind {
  name: string;
  what: string;
  steps: string[];
  fields: { key: string; label: string; placeholder: string; secret?: boolean }[];
}

const KINDS: Record<Network, Kind> = {
  facebook: {
    name: 'Facebook Page and Instagram',
    what: 'Puts planned posts up, reads their numbers back, and brings messages and comments into your team inbox. An Instagram professional account that belongs to the Page comes with it.',
    steps: [
      'You need your own app at Meta: make one for your business at developers.facebook.com.',
      'Link the app to the business that owns your Page and your Instagram account. Meta lets your app work without its review only for a business you own or manage yourself.',
      'Give the app the rights to post on the Page and on Instagram, to read their numbers, to read and answer messages and comments, and to read lead forms.',
      'In your business’s settings at Meta, make a system user, give it this one Page and the app, and make a key (Meta says “token”) with those rights. Copy it here.',
    ],
    fields: [{ key: 'token', label: 'Access token', placeholder: '', secret: true }],
  },
  bluesky: {
    name: 'Bluesky',
    what: 'Puts planned posts up, and reads likes, answers and reposts back.',
    steps: [
      'In Bluesky, open Settings and look for “App passwords”.',
      'Add one and call it SAM. Bluesky shows it once.',
      'Copy it here. Never type the password you sign in with yourself.',
    ],
    fields: [
      { key: 'handle', label: 'Your name on Bluesky', placeholder: 'your-shop.bsky.social' },
      {
        key: 'password',
        label: 'App password',
        placeholder: 'abcd-efgh-ijkl-mnop',
        secret: true,
      },
    ],
  },
  mastodon: {
    name: 'Mastodon',
    what: 'Puts planned posts up, and reads favourites, answers and boosts back.',
    steps: [
      'On your Mastodon server, open Preferences > Development and make a new application called SAM.',
      'Give it these rights: read, write:media and write:statuses.',
      'Open the application and copy “Your access token” here.',
    ],
    fields: [
      { key: 'server', label: 'Your server', placeholder: 'mastodon.social' },
      { key: 'token', label: 'Access token', placeholder: '', secret: true },
    ],
  },
  telegram: {
    name: 'Telegram',
    what: 'What people write to your own bot lands in your team inbox, and you answer it there.',
    steps: [
      'In Telegram, write /newbot to @BotFather and choose a name for your bot.',
      'Copy the token it gives you here. Use this bot only for SAM.',
      'Put the bot’s link on your website: customers always write first. Telegram keeps their messages for a day at most, so open SAM every day.',
    ],
    fields: [{ key: 'token', label: 'Token', placeholder: '12345678:AbC…', secret: true }],
  },
};

function ConnectForm({ kind, onDone }: { kind: Network; onDone: (done: boolean) => void }) {
  const k = KINDS[kind];
  const [keys, setKeys] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  return (
    <form
      className="form-grid"
      aria-label={`Connect ${k.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => call('connectSocial', { network: kind, keys })).then((ok) => {
          if (ok) onDone(true);
        });
      }}
    >
      <ol className="muted">
        {k.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {k.fields.map((f) => (
        <Field key={f.key} label={f.label}>
          <input
            {...(f.secret === true ? { type: 'password', autoComplete: 'new-password' } : {})}
            required
            placeholder={f.placeholder}
            value={keys[f.key] ?? ''}
            onChange={(e) => {
              setKeys({ ...keys, [f.key]: e.target.value });
            }}
          />
        </Field>
      ))}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Trying it…' : 'Connect'}
        </button>
        <button
          type="button"
          onClick={() => {
            onDone(false);
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Messages and comments of one account in the inbox: off until switched on. */
function InboxTick({ account, reload }: { account: Account; reload: () => void }) {
  const [on, setOn] = useState(account.inbox);
  const { busy, error, run } = useAction();
  const name = account.network === 'instagram' ? 'Instagram' : 'Facebook';
  return (
    <>
      <label className="check">
        <input
          type="checkbox"
          checked={on}
          disabled={busy}
          onChange={(e) => {
            const next = e.target.checked;
            setOn(next);
            void run(() => call('setSocialInbox', { network: account.network, on: next })).then(
              (ok) => {
                if (!ok) setOn(!next);
                reload();
              },
            );
          }}
        />
        Bring new {name} messages and comments into the team inbox
      </label>
      <ErrorNote error={error} />
    </>
  );
}

function NetworkCard({
  kind,
  accounts,
  can,
  reload,
}: {
  kind: Network;
  accounts: Account[];
  can: Can;
  reload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const k = KINDS[kind];
  return (
    <Card title={k.name}>
      <p className="muted">{k.what}</p>
      {accounts.map((a) => (
        <div key={a.network}>
          <p>
            <Badge tone="good">Connected</Badge> <strong>{a.name}</strong>{' '}
            {a.network === 'instagram' ? 'on Instagram' : ''}
            {a.checkedAt === null ? null : (
              <span className="muted small"> last looked {when(a.checkedAt)}</span>
            )}
          </p>
          {a.problem === null ? null : <p className="error">{a.problem}</p>}
          {can('setSocialInbox') && a.network !== 'telegram' && kind === 'facebook' ? (
            <InboxTick account={a} reload={reload} />
          ) : null}
        </div>
      ))}
      {kind === 'facebook' && accounts.length > 0 ? (
        <p className="muted small">
          Meta lets a business answer a message for 24 hours after the person last wrote. SAM sends
          nothing after that.
        </p>
      ) : null}
      {!can('connectSocial') ? null : open ? (
        <ConnectForm
          kind={kind}
          onDone={(done) => {
            setOpen(false);
            if (done) reload();
          }}
        />
      ) : (
        <div className="row">
          <button
            type="button"
            onClick={() => {
              setOpen(true);
            }}
          >
            {accounts.length === 0 ? `Connect ${k.name}` : 'Use another key'}
          </button>
          {accounts.length === 0 ? null : (
            <ActionButton
              label="Disconnect"
              confirm={`Disconnect ${k.name}? What is in SAM stays. SAM posts and reads nothing there any more.`}
              run={() => call('disconnectSocial', { network: kind })}
              done={reload}
            />
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Forms in advertisements

interface LeadForm {
  id: string;
  source: 'google' | 'meta';
  name: string;
  campaignId: string | null;
  consentQuestion: string | null;
  consentAnswer: string | null;
  consentText: string | null;
  checkedAt: string | null;
  problem: string | null;
  testedAt: string | null;
  leads: number;
  questions: string[];
}

function EditLeadForm({ form: f, can, done }: { form: LeadForm; can: Can; done: () => void }) {
  const campaigns = useLoad<{ id: string; name: string }[]>(can('campaigns') ? 'campaigns' : null);
  const [name, setName] = useState(f.name);
  const [campaignId, setCampaignId] = useState(f.campaignId ?? '');
  const [question, setQuestion] = useState(f.consentQuestion ?? '');
  const [answer, setAnswer] = useState(f.consentAnswer ?? 'Yes');
  const [text, setText] = useState(f.consentText ?? '');
  const { busy, error, run } = useAction();
  const questions = [...new Set([...f.questions, ...(question === '' ? [] : [question])])];
  return (
    <form
      aria-label={`Change ${f.name}`}
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('updateLeadForm', {
            id: f.id,
            form: {
              name,
              campaignId: campaignId === '' ? null : campaignId,
              consent: question === '' ? null : { question, answer, text },
            },
          }),
        ).then((ok) => {
          if (ok) done();
        });
      }}
    >
      <Field label="Name">
        <input
          required
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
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
      <Field label="The question that asks for marketing email">
        <select
          value={question}
          onChange={(e) => {
            setQuestion(e.target.value);
          }}
        >
          <option value="">The form does not ask: nobody is signed up</option>
          {questions.map((q) => (
            <option key={q} value={q}>
              {q}
            </option>
          ))}
        </select>
      </Field>
      {f.questions.length === 0 ? (
        <p className="muted small">The questions show here after the first answer or test.</p>
      ) : null}
      {question === '' ? null : (
        <>
          <Field label="The answer that means yes">
            <input
              required
              value={answer}
              onChange={(e) => {
                setAnswer(e.target.value);
              }}
            />
          </Field>
          <Field label="The words people see with it">
            <textarea
              rows={3}
              required
              value={text}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
          </Field>
        </>
      )}
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
        <button type="button" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function LeadForms({ can }: { can: Can }) {
  const data = useLoad<{ forms: LeadForm[]; address: string | null; facebook: boolean }>(
    'leadForms',
  );
  const [name, setName] = useState('');
  const [key, setKey] = useState<{ id: string; name: string; key: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ id: string; name: string; added: boolean }[] | null>(null);
  const { busy, error, run } = useAction();
  if (data.data === null) return <ErrorNote error={data.error} />;
  const { forms, address, facebook } = data.data;
  return (
    <Card title="Forms in your advertisements">
      <p className="muted">
        Whoever fills one in becomes a contact, with the form and campaign they came from. They get
        marketing email only if the form asked and they said yes.
      </p>
      {forms.length === 0 ? null : (
        <ul className="list" aria-label="Advertisement forms">
          {forms.map((f) => (
            <li key={f.id}>
              <p>
                <strong>{f.name}</strong>{' '}
                <span className="muted small">
                  {f.source === 'google' ? 'Google' : 'Facebook and Instagram'}, answers so far:{' '}
                  {f.leads}
                </span>{' '}
                {f.testedAt === null ? null : <Badge>test came in {when(f.testedAt)}</Badge>}
              </p>
              {f.problem === null ? null : <p className="error">{f.problem}</p>}
              {f.source === 'google' && address !== null ? (
                <CopyBox label={`Address for ${f.name}`} value={`${address}${f.id}`} />
              ) : null}
              {key?.id === f.id ? (
                <>
                  <CopyBox label={`Key for ${f.name}`} value={key.key} />
                  <p className="muted small">
                    Copy the key now: SAM does not show it again. In Google Ads, open your lead
                    form, find where answers can be sent to a webhook, and paste the address and the
                    key. Then send test data from there.
                  </p>
                </>
              ) : null}
              {editing === f.id ? (
                <EditLeadForm
                  form={f}
                  can={can}
                  done={() => {
                    setEditing(null);
                    data.reload();
                  }}
                />
              ) : (
                <div className="row">
                  <button
                    type="button"
                    onClick={() => {
                      setEditing(f.id);
                    }}
                  >
                    Campaign and consent
                  </button>
                  <ActionButton
                    label={`Remove ${f.name}`}
                    confirm={`Stop taking answers from “${f.name}”? The contacts stay.`}
                    run={() => call('removeLeadForm', { id: f.id })}
                    done={data.reload}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <h3>Google</h3>
      {address === null ? (
        <p className="muted">
          Google sends answers to an address on the internet, so{' '}
          <a href="#/settings">connect your website relay</a> first.
        </p>
      ) : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await call<{ form: { id: string; name: string }; key: string }>(
                'addGoogleLeadForm',
                { name },
              );
              setKey({ id: r.form.id, name: r.form.name, key: r.key });
              setName('');
              data.reload();
            });
          }}
        >
          <Field label="Name of the Google form">
            <input
              required
              maxLength={100}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          </Field>
          <button type="submit" disabled={busy}>
            Add Google form
          </button>
        </form>
      )}
      <h3>Facebook and Instagram</h3>
      {!facebook ? (
        <p className="muted">Connect your Facebook Page above first.</p>
      ) : meta === null ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setMeta(await call('metaLeadForms'));
            });
          }}
        >
          Show the forms of my Page
        </button>
      ) : meta.length === 0 ? (
        <Empty>Your Page has no lead forms.</Empty>
      ) : (
        <ul className="plain">
          {meta.map((f) => (
            <li key={f.id} className="row">
              {f.name}{' '}
              {f.added || forms.some((x) => x.source === 'meta' && x.name === f.name) ? (
                <Badge tone="good">added</Badge>
              ) : (
                <ActionButton
                  label={`Add ${f.name}`}
                  run={() => call('addMetaLeadForm', { remoteId: f.id })}
                  done={() => {
                    setMeta(meta.map((x) => (x.id === f.id ? { ...x, added: true } : x)));
                    data.reload();
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

// ---------------------------------------------------------------- Advertising lists

interface AdCheck {
  people: number;
  phones: number;
  leftOut: { why: string; people: number }[];
}

function CoversAds() {
  const data = useLoad<{ words: string; by: string; at: string } | null>('consentCoversAds');
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState('');
  const { busy, error, run } = useAction();
  const save = (next: string | null) => {
    void run(() => call('setConsentCoversAds', { words: next })).then((ok) => {
      if (ok) {
        setOpen(false);
        data.reload();
      }
    });
  };
  return (
    <>
      {data.data !== null ? (
        <p>
          {data.data.by} said on {day(data.data.at)} that everyone who signs up agrees to
          advertising services: “{data.data.words}”{' '}
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={() => {
              save(null);
            }}
          >
            That is not so any more
          </button>
        </p>
      ) : open ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save(words);
          }}
        >
          <Field label="The exact text everyone saw when they signed up for marketing">
            <textarea
              rows={3}
              required
              value={words}
              onChange={(e) => {
                setWords(e.target.value);
              }}
            />
          </Field>
          <p className="muted small">
            Only if it says that their address is given to services like Google or Facebook for
            advertising. SAM can’t check that for you, and writes down that you said it.
          </p>
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              This text covers advertising services
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <p className="muted">
          A yes to marketing email is not a yes to advertising services. Ask for it with a tick box
          of its own on a <a href="#/forms">form</a> (“Permission for advertising services”), or
          write it down on someone’s page.{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              setOpen(true);
            }}
          >
            My sign-up text already asks for it
          </button>
        </p>
      )}
      <ErrorNote error={error} />
    </>
  );
}

function AdLists({ can }: { can: Can }) {
  const lists = useLoad<{ id: string; name: string }[]>(can('segments') ? 'segments' : null);
  const [service, setService] = useState('google');
  const [use, setUse] = useState('show');
  const [listId, setListId] = useState('');
  const [check, setCheck] = useState<AdCheck | null>(null);
  const { busy, error, run } = useAction();
  const list = { service, use, listId: listId === '' ? null : listId };
  const pick = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setCheck(null);
  };
  return (
    <Card title="Advertising lists">
      <p className="muted">
        A file for an advertising service, to show your advertisements to these customers or to
        leave them out. It holds only scrambled email addresses and phone numbers. You upload it
        yourself.
      </p>
      <CoversAds />
      <div className="row">
        <Field label="Advertising service">
          <select value={service} onChange={pick(setService)}>
            <option value="google">Google Ads</option>
            <option value="meta">Facebook and Instagram</option>
            <option value="linkedin">LinkedIn</option>
            <option value="microsoft">Microsoft Advertising</option>
          </select>
        </Field>
        <Field label="What for">
          <select value={use} onChange={pick(setUse)}>
            <option value="show">Show advertisements to them</option>
            <option value="leaveOut">Leave these customers out</option>
          </select>
        </Field>
        <Field label="Who">
          <select value={listId} onChange={pick(setListId)}>
            <option value="">Everyone</option>
            {(lists.data ?? []).map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </Field>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void run(async () => {
              setCheck(await call('checkAdList', { list }));
            });
          }}
        >
          Count them
        </button>
      </div>
      {check === null ? null : (
        <div role="status">
          <p>
            People in the file: <strong>{check.people}</strong>
            {check.phones === 0 ? '' : `, ${String(check.phones)} of them with a phone number`}.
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
          {check.people === 0 ? null : (
            <>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    const f = await call<{ name: string; csv: string; check: AdCheck }>(
                      'exportAdList',
                      { list },
                    );
                    setCheck(f.check);
                    saveFile(f.name, f.csv, 'text/csv');
                  });
                }}
              >
                Save the file
              </button>
              <p className="muted small">
                When someone says no later, SAM leaves them out of the next file, but the service
                still has the old one. Upload a new file in its place, and delete old files.
              </p>
            </>
          )}
        </div>
      )}
      <ErrorNote error={error} />
    </Card>
  );
}

/** One person's yes or no to advertising services, next to their other permissions. */
export function AdConsentLine({ contactId, can }: { contactId: string; can: Can }) {
  const data = useLoad<{
    agreed: boolean;
    words: string;
    source: string;
    updatedAt: string;
  } | null>(can('adConsent') ? 'adConsent' : null, { contactId });
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState('');
  const { busy, error, run } = useAction();
  const save = (agreed: boolean, said: string) => {
    void run(() => call('setAdConsent', { contactId, agreed, words: said })).then((ok) => {
      if (ok) {
        setOpen(false);
        data.reload();
      }
    });
  };
  const c = data.data;
  return (
    <>
      <p>
        Advertising services:{' '}
        {c === null ? (
          <span className="muted">Not asked yet</span>
        ) : (
          <>
            <Badge tone={c.agreed ? 'good' : 'warn'}>{c.agreed ? 'Agreed' : 'Said no'}</Badge>{' '}
            <span className="muted">
              “{c.words}” · {c.source}, {day(c.updatedAt)}
            </span>
          </>
        )}
      </p>
      {!can('setAdConsent') ? null : open ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save(true, words);
          }}
        >
          <Field label="What exactly did they agree to?">
            <input
              required
              value={words}
              onChange={(e) => {
                setWords(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" disabled={busy}>
              Save their yes
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="row">
          {c?.agreed === true ? null : (
            <button
              type="button"
              onClick={() => {
                setOpen(true);
              }}
            >
              They agreed to advertising services
            </button>
          )}
          {c?.agreed === false ? null : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                save(false, 'No advertising services');
              }}
            >
              They said no to advertising services
            </button>
          )}
        </div>
      )}
      <ErrorNote error={data.error ?? error} />
    </>
  );
}

// ---------------------------------------------------------------- The screen, and answering

/** Social accounts, forms in advertisements and advertising lists. */
export function SocialPage({ can }: { can: Can }) {
  const data = useLoad<{ accounts: Account[]; relay: boolean }>('socialAccounts');
  return (
    <>
      <Header title="Social and advertising" />
      <MarketingTabs current="social" can={can} />
      <ErrorNote error={data.error} />
      {data.data === null ? (
        data.error === null ? (
          <Loading what="accounts" />
        ) : null
      ) : (
        <>
          <p className="muted">
            Every account is your own, with your own key, kept encrypted on this computer. A network
            can change its rules and prices, and may charge you for some things. Plan posts in the{' '}
            <a href="#/calendar">calendar</a>.
          </p>
          <div className="grid2">
            {(['facebook', 'bluesky', 'mastodon', 'telegram'] as const).map((k) => (
              <NetworkCard
                key={k}
                kind={k}
                accounts={
                  data.data?.accounts.filter(
                    (a) => a.network === k || (k === 'facebook' && a.network === 'instagram'),
                  ) ?? []
                }
                can={can}
                reload={data.reload}
              />
            ))}
          </div>
          {data.data.accounts.some((a) => a.network === 'instagram') && !data.data.relay ? (
            <p className="muted">
              Instagram fetches the picture of a post from the internet. Without your website relay,
              SAM can’t put Instagram posts up; you can still put them up yourself.
            </p>
          ) : null}
          <p className="muted small">
            Signal is not here: it has no official way for a business to connect a program. For
            LinkedIn, X and TikTok, SAM gets the post ready and you put it up yourself.
          </p>
        </>
      )}
      {can('leadForms') ? <LeadForms can={can} /> : null}
      {can('checkAdList') ? <AdLists can={can} /> : null}
    </>
  );
}

/** Answering on Facebook, Instagram or Telegram, inside the network's own time for it. */
export function SocialAnswer({
  id,
  name,
  can,
  changed,
  reload,
}: {
  id: string;
  name: string | null;
  can: Can;
  /** Read again when the conversation did. */
  changed: unknown;
  reload: () => void;
}) {
  const how = useLoad<{
    kind: 'message' | 'comment';
    until: string | null;
    closed: string | null;
    longest: number;
  }>('socialAnswering', { id }, [changed]);
  const [wanted, setWanted] = useState<'reply' | 'note'>('reply');
  const [text, setText] = useState('');
  const { busy, error, run } = useAction();
  if (how.data === null) return <ErrorNote error={how.error} />;
  const { kind: about, until, closed, longest } = how.data;
  const mayReply = can('replyToSocial') && closed === null;
  const kind = mayReply ? wanted : 'note';
  if (!mayReply && !can('addMailNote')) return closed === null ? null : <p>{closed}</p>;
  const send = (done: boolean) => {
    void run(() =>
      kind === 'note'
        ? call('addMailNote', { id, text })
        : call('replyToSocial', { id, reply: { body: text, done } }),
    ).then((ok) => {
      if (ok) setText('');
      reload();
    });
  };
  return (
    <form
      className="mail-answer"
      onSubmit={(e) => {
        e.preventDefault();
        send(false);
      }}
    >
      {closed === null ? null : <p className="muted">{closed}</p>}
      {until === null ? null : (
        <p className="muted small">You can answer until {when(until)} (the network’s rule).</p>
      )}
      {mayReply && can('addMailNote') ? (
        <div className="row" role="radiogroup" aria-label="What to write">
          {(['reply', 'note'] as const).map((k) => (
            <label key={k} className="check">
              <input
                type="radio"
                name="kind"
                checked={kind === k}
                onChange={() => {
                  setWanted(k);
                }}
              />
              {k === 'note'
                ? 'Internal note'
                : about === 'comment'
                  ? 'Public answer under their comment'
                  : `Answer to ${name ?? 'them'}`}
            </label>
          ))}
        </div>
      ) : null}
      <textarea
        aria-label={kind === 'reply' ? 'Your answer' : 'Your note'}
        rows={3}
        maxLength={kind === 'reply' ? longest : undefined}
        placeholder={
          kind === 'note'
            ? 'Only your team sees this. Type @ and a name to tell someone.'
            : about === 'comment'
              ? 'Everyone can read this answer.'
              : 'Write a short answer.'
        }
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy || text.trim() === ''}>
          {kind === 'note' ? 'Save note' : busy ? 'Sending…' : 'Send answer'}
        </button>
        {kind === 'reply' ? (
          <button
            type="button"
            disabled={busy || text.trim() === ''}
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

import { useState, type ReactNode } from 'react';
import { call, when } from '../api.js';
import { ActionButton, CopyBox, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, go, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

// ---------------------------------------------------------------- Approve before publishing

interface ContentApproval {
  kind: 'email' | 'page' | 'post';
  id: string;
  name: string;
  status: 'pending' | 'approved' | 'rejected' | null;
  requestedByName: string | null;
  requestedAt: string | null;
  decidedByName: string | null;
  note: string | null;
}

/** Shows whether an email or page may go out, and asks for or gives the yes. */
export function ApprovalBar({
  kind,
  id,
  updatedAt,
  can,
}: {
  kind: 'email' | 'page' | 'post';
  id: string;
  /** The version on screen: a yes only counts for what the admin has seen. */
  updatedAt: string;
  can: Can;
}) {
  const a = useLoad<ContentApproval & { on: boolean }>(
    can('contentApproval') ? 'contentApproval' : null,
    { kind, id },
  );
  const [note, setNote] = useState('');
  if (a.data?.on !== true) return <ErrorNote error={a.error} />;
  const { status, requestedByName, decidedByName } = a.data;
  const what =
    kind === 'email'
      ? 'email is sent'
      : kind === 'page'
        ? 'page (or a change to it) goes live'
        : 'post is put up by SAM';
  const decide = (decision: string) =>
    call('decideContentApproval', { kind, id, decision, note, updatedAt });
  return (
    <Card title="Approval">
      <p role="status">
        {status === 'approved' ? (
          <>
            <Badge tone="good">approved</Badge> {decidedByName ?? 'An admin'} said yes. Changing it
            needs a new yes.
          </>
        ) : status === 'rejected' ? (
          <>
            <Badge tone="bad">not approved</Badge> {decidedByName ?? 'An admin'} said no
            {a.data.note === null ? '.' : `: “${a.data.note}”`}
          </>
        ) : status === 'pending' ? (
          <>
            <Badge tone="warn">waiting</Badge> {requestedByName ?? 'Someone'} asked for a yes.
          </>
        ) : (
          <>An admin has to say yes before this {what}.</>
        )}
      </p>
      {status === 'approved' ? null : can('decideContentApproval') ? (
        <>
          <Field label="Note for the team (optional)">
            <input
              value={note}
              maxLength={2000}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <ActionButton primary label="Say yes" run={() => decide('approved')} done={a.reload} />
            <ActionButton label="Say no" run={() => decide('rejected')} done={a.reload} />
          </div>
        </>
      ) : status !== 'pending' && can('requestContentApproval') ? (
        <ActionButton
          primary
          label="Ask for a yes"
          run={() => call('requestContentApproval', { kind, id })}
          done={a.reload}
        />
      ) : null}
    </Card>
  );
}

/** On the Approvals screen: the setting, and what is waiting. */
export function MarketingApprovalCard({ can }: { can: Can }) {
  const data = useLoad<{ on: boolean; items: ContentApproval[] }>('marketingApprovals');
  const { busy, error, run } = useAction();
  if (data.data === null) return <ErrorNote error={data.error} />;
  const { on, items } = data.data;
  return (
    <Card title="Emails, landing pages and social posts">
      <label className="check">
        <input
          type="checkbox"
          checked={on}
          disabled={busy || !can('setMarketingApproval')}
          onChange={(e) => {
            const next = e.target.checked;
            void run(() => call('setMarketingApproval', { on: next })).then(data.reload);
          }}
        />
        Marketing emails, landing pages and posts SAM puts up need an admin's yes first
      </label>
      <ErrorNote error={error} />
      {!on ? null : items.length === 0 ? (
        <Empty>No email, page or post is waiting.</Empty>
      ) : (
        <ul className="list">
          {items.map((i) => (
            <li key={`${i.kind}:${i.id}`}>
              <a href={`#/${{ email: 'emails', page: 'pages', post: 'posts' }[i.kind]}/${i.id}`}>
                {i.name}
              </a>{' '}
              <span className="muted small">
                {{ email: 'email', page: 'landing page', post: 'social post' }[i.kind]} · asked by{' '}
                {i.requestedByName ?? 'someone'} · {when(i.requestedAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Website pop-up

export interface FormPopup {
  title: string;
  when: 'seconds' | 'scroll' | 'leaving';
  amount: number;
  againAfterDays: number;
}

const POPUP_WHEN: Record<FormPopup['when'], string> = {
  seconds: 'After some seconds',
  scroll: 'When someone has scrolled down',
  leaving: 'When someone is about to leave (on computers)',
};

/** Turns a form into a pop-up on the business's own website. */
export function FormPopupCard({
  id,
  formName,
  popup,
  code,
  can,
  reload,
}: {
  id: string;
  formName: string;
  popup: FormPopup | null;
  code: string | null;
  can: Can;
  reload: () => void;
}) {
  const [title, setTitle] = useState(popup?.title ?? formName);
  const [at, setAt] = useState<FormPopup['when']>(popup?.when ?? 'seconds');
  const [amount, setAmount] = useState(popup?.amount ?? 10);
  const [days, setDays] = useState(popup?.againAfterDays ?? 30);
  const { busy, error, run } = useAction();
  const save = (next: FormPopup | null) =>
    run(async () => {
      await call('updateForm', { id, patch: { popup: next } });
      reload();
    });
  return (
    <Card title="Website pop-up">
      <p className="muted">
        Shows this form over your own website. People can close it with ✕ or Escape. Changes reach
        your website within 5 minutes.
      </p>
      {popup === null ? null : code === null ? (
        <p>
          The pop-up is on. Connect the website relay under <a href="#/settings">Settings</a> to get
          the code for your website.
        </p>
      ) : (
        <CopyBox
          label="Pop-up code (paste it once, on every page that should show it)"
          value={code}
        />
      )}
      {can('updateForm') ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void save({
              title,
              when: at,
              amount: at === 'leaving' ? 0 : amount,
              againAfterDays: days,
            });
          }}
        >
          <Field label="Pop-up title">
            <input
              required
              maxLength={100}
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          </Field>
          <Field label="When it appears">
            <select
              value={at}
              onChange={(e) => {
                const next = e.target.value as FormPopup['when'];
                setAt(next);
                if (next !== at) setAmount(next === 'scroll' ? 50 : 10);
              }}
            >
              {Object.entries(POPUP_WHEN).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
          {at === 'leaving' ? null : (
            <Field label={at === 'seconds' ? 'Seconds to wait' : 'How far down (%)'}>
              <input
                type="number"
                required
                min={at === 'seconds' ? 0 : 1}
                max={at === 'seconds' ? 600 : 100}
                value={amount}
                onChange={(e) => {
                  setAmount(Number(e.target.value));
                }}
              />
            </Field>
          )}
          <Field label="After closing or answering, stay away for (days)">
            <input
              type="number"
              required
              min={1}
              max={365}
              value={days}
              onChange={(e) => {
                setDays(Number(e.target.value));
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {popup === null ? 'Turn on the pop-up' : 'Save pop-up'}
            </button>
            {popup === null ? null : (
              <button type="button" disabled={busy} onClick={() => void save(null)}>
                Turn off the pop-up
              </button>
            )}
          </div>
        </form>
      ) : null}
    </Card>
  );
}

// ---------------------------------------------------------------- Page tests

interface VersionCount {
  views: number;
  signUps: number;
  rate: number;
}
export interface PageTest {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  kept: 'a' | 'b' | null;
  a: VersionCount;
  b: VersionCount;
  verdict: 'too_little' | 'even' | 'a' | 'b';
  html: string;
}

const VERDICT: Record<PageTest['verdict'], string> = {
  too_little:
    'Too little data to choose yet. Wait for at least 100 visits to each version and 10 sign-ups.',
  even: 'No clear difference so far. Keep going, or keep the one you like best.',
  a: 'The first version is clearly doing better.',
  b: 'The second version is clearly doing better.',
};

/** Two versions of a page side by side, half of the visitors each. */
export function PageTestCard({
  id,
  tests,
  can,
  reload,
  editor,
}: {
  id: string;
  tests: PageTest[];
  can: Can;
  reload: () => void;
  /** The page editor for the second version; it gets a function that closes it. */
  editor: (close: () => void) => ReactNode;
}) {
  const [making, setMaking] = useState(false);
  const test = tests.find((t) => t.endedAt === null);
  const past = tests.filter((t) => t.endedAt !== null);
  const percent = (n: number) => `${(n * 100).toFixed(1)}%`;
  return (
    <Card title="Test a second version">
      {test === undefined ? (
        making ? (
          editor(() => {
            setMaking(false);
          })
        ) : (
          <>
            <p className="muted">
              Half of your visitors see a second version with its own title and content. SAM counts
              which one gets more sign-ups.
            </p>
            {can('startPageTest') ? (
              <button
                type="button"
                onClick={() => {
                  setMaking(true);
                }}
              >
                Make a second version
              </button>
            ) : null}
          </>
        )
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>Version</th>
                <th>Visits</th>
                <th>Sign-ups</th>
                <th>Rate</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(['a', 'b'] as const).map((v) => (
                <tr key={v}>
                  <td>{v === 'a' ? 'First (the page as it is)' : `Second: ${test.title}`}</td>
                  <td>{test[v].views}</td>
                  <td>{test[v].signUps}</td>
                  <td>{percent(test[v].rate)}</td>
                  <td>
                    {can('endPageTest') ? (
                      <ActionButton
                        label={`Use ${v === 'a' ? 'the first' : 'the second'} version`}
                        confirm="End the test and show this version to everyone?"
                        run={() => call('endPageTest', { id, keep: v })}
                        done={reload}
                      />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p role="status">{VERDICT[test.verdict]}</p>
          <details>
            <summary>See the second version</summary>
            <iframe
              title="Second version preview"
              className="page-preview"
              sandbox=""
              srcDoc={test.html}
            />
          </details>
        </>
      )}
      {past.length === 0 ? null : (
        <ul className="plain muted small" aria-label="Earlier tests">
          {past.map((t) => (
            <li key={t.id}>
              “{t.title}”, ended {when(t.endedAt)}: {percent(t.a.rate)} against {percent(t.b.rate)},
              kept the {t.kept === 'b' ? 'second' : 'first'} version
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Similar people

interface SimilarPeople {
  basedOn: number;
  people: { contactId: string; name: string; score: number; reasons: string[] }[];
}

/** Finds people who look like those on a list, or like the won customers. */
export function SimilarPeopleCard({
  lists,
  can,
}: {
  lists: { id: string; name: string }[];
  can: Can;
}) {
  const [listId, setListId] = useState('');
  const [found, setFound] = useState<SimilarPeople | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Find similar people">
      <p className="muted">
        Compares industry, source, stage, score and your own pick-list fields, and says why someone
        is alike.
      </p>
      <div className="row">
        <Field label="People like">
          <select
            value={listId}
            onChange={(e) => {
              setListId(e.target.value);
              setFound(null);
            }}
          >
            <option value="">Customers with a won deal</option>
            {lists.map((l) => (
              <option key={l.id} value={l.id}>
                Those on “{l.name}”
              </option>
            ))}
          </select>
        </Field>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setFound(null);
            void run(async () => {
              setFound(await call('similarPeople', listId === '' ? {} : { listId }));
            });
          }}
        >
          Find people
        </button>
      </div>
      <ErrorNote error={error} />
      {found === null ? null : found.people.length === 0 ? (
        <Empty>Nobody else stands out as similar.</Empty>
      ) : (
        <>
          <p className="muted small">
            Based on {found.basedOn} {found.basedOn === 1 ? 'person' : 'people'}. 100 means alike in
            every way that sets them apart.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>Contact</th>
                <th>How alike</th>
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {found.people.map((p) => (
                <tr key={p.contactId}>
                  <td>
                    <a href={`#/contacts/${p.contactId}`}>{p.name}</a>
                  </td>
                  <td>{p.score}</td>
                  <td className="small">{p.reasons.join(' · ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {can('saveSimilarList') ? (
            <SpecForm
              specs={[{ key: 'name', label: 'Save them as a list called', required: true }]}
              submit="Save as a list"
              onSubmit={async (v) => {
                const list = await call<{ id: string }>('saveSimilarList', {
                  ...v,
                  contactIds: found.people.map((p) => p.contactId),
                });
                go(`/lists/${list.id}`);
              }}
            />
          ) : null}
        </>
      )}
    </Card>
  );
}

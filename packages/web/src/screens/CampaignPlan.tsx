import { useState } from 'react';
import { call } from '../api.js';
import { Card, ErrorNote, Field, go, useAction, useLoad } from '../ui.js';

const CHANNELS: Record<string, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  x: 'X',
  tiktok: 'TikTok',
  google: 'Google Business',
};

/** As core's CampaignPlan. */
interface Plan {
  name: string;
  emails: { subject: string; body: string; day: number }[];
  page: { title: string; description: string; text: string; points: string[] } | null;
  posts: { channel: string; text: string; day: number }[];
  warnings: string[];
}
type Kept<T> = T & { keep: boolean };
interface Draft {
  name: string;
  emails: Kept<Plan['emails'][number]>[];
  page: Kept<{ title: string; description: string; text: string; points: string }> | null;
  posts: Kept<Plan['posts'][number]>[];
  warnings: string[];
}

const changed = <T,>(list: T[], i: number, change: Partial<T>) =>
  list.map((x, n) => (n === i ? { ...x, ...change } : x));

/** A goal becomes emails, a page and posts to read, change and keep as drafts. */
export function PlanCampaign({ onCancel }: { onCancel: () => void }) {
  const [goal, setGoal] = useState('');
  const [audience, setAudience] = useState('');
  const [emails, setEmails] = useState('3');
  const [posts, setPosts] = useState('3');
  const [channels, setChannels] = useState(['facebook', 'instagram']);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [startsOn, setStartsOn] = useState('');
  const [formId, setFormId] = useState('');
  const forms = useLoad<{ id: string; name: string }[]>(draft === null ? null : 'forms');
  const plan = useAction();
  const save = useAction();
  const kept =
    draft !== null &&
    (draft.emails.some((e) => e.keep) ||
      draft.posts.some((p) => p.keep) ||
      draft.page?.keep === true);
  const dayField = (label: string, value: number, onChange: (day: number) => void) => (
    <Field label={label}>
      <input
        type="number"
        min={0}
        max={365}
        value={value}
        onChange={(e) => {
          onChange(Math.max(0, Math.round(Number(e.target.value))));
        }}
      />
    </Field>
  );

  return (
    <Card title="Plan a campaign with AI">
      <p className="muted">
        Say what you want to reach. The AI on this computer writes the emails, a page and posts. You
        read and change them, and keep what you like as drafts. Nothing is sent or put online.
      </p>
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void plan.run(async () => {
            const p = await call<Plan>('planCampaign', {
              plan: {
                goal,
                audience,
                emails: Number(emails),
                posts: Number(posts),
                channels,
              },
            });
            setDraft({
              name: p.name.slice(0, 80),
              emails: p.emails.map((x) => ({ ...x, keep: true })),
              page:
                p.page === null
                  ? null
                  : { ...p.page, points: p.page.points.join('\n'), keep: true },
              posts: p.posts.map((x) => ({ ...x, keep: true })),
              warnings: p.warnings,
            });
          });
        }}
      >
        <div className="wide">
          <Field label="Your goal">
            <textarea
              rows={3}
              required
              minLength={5}
              maxLength={1000}
              value={goal}
              placeholder="Ten new customers for spring garden work. First visit is free until 30 April."
              onChange={(e) => {
                setGoal(e.target.value);
              }}
            />
          </Field>
        </div>
        <div className="wide">
          <Field label="Who is it for? (optional)">
            <input
              value={audience}
              maxLength={300}
              onChange={(e) => {
                setAudience(e.target.value);
              }}
            />
          </Field>
        </div>
        <Field label="Emails">
          <select
            value={emails}
            onChange={(e) => {
              setEmails(e.target.value);
            }}
          >
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </Field>
        <Field label="Social posts">
          <select
            value={posts}
            onChange={(e) => {
              setPosts(e.target.value);
            }}
          >
            {[0, 1, 2, 3, 4, 5, 6].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </Field>
        {posts === '0' ? null : (
          <fieldset className="wide">
            <legend>Where you post</legend>
            {Object.entries(CHANNELS).map(([key, label]) => (
              <label key={key} className="check">
                <input
                  type="checkbox"
                  checked={channels.includes(key)}
                  onChange={(e) => {
                    setChannels(
                      e.target.checked ? [...channels, key] : channels.filter((c) => c !== key),
                    );
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
        )}
        <div className="row wide">
          <button
            type="submit"
            className={draft === null ? 'primary' : ''}
            disabled={
              plan.busy || goal.trim().length < 5 || (posts !== '0' && channels.length === 0)
            }
          >
            {plan.busy ? 'Writing…' : draft === null ? 'Write a plan' : 'Write another plan'}
          </button>
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </form>
      <ErrorNote error={plan.error} />
      {draft === null ? null : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const keep = <T extends object>(list: Kept<T>[]) =>
              list.filter((x) => x.keep).map(({ keep: _k, ...rest }) => rest);
            const page = draft.page;
            void save.run(async () => {
              const c = await call<{ id: string }>('createPlannedCampaign', {
                plan: {
                  name: draft.name,
                  startsOn,
                  emails: keep(draft.emails),
                  page:
                    page?.keep === true
                      ? {
                          title: page.title,
                          description: page.description,
                          text: page.text,
                          points: page.points.split('\n'),
                          ...(formId === '' ? {} : { formId }),
                        }
                      : null,
                  posts: keep(draft.posts),
                },
              });
              go(`/campaigns/${c.id}`);
            });
          }}
        >
          <h3>The plan</h3>
          <p className="muted">Untick what you don’t want, and change any words.</p>
          {draft.warnings.map((w) => (
            <p key={w} className="warn" role="note">
              {w}
            </p>
          ))}
          <div className="form-grid">
            <Field label="Campaign name">
              <input
                required
                maxLength={80}
                value={draft.name}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                }}
              />
            </Field>
            <Field label="First day">
              <input
                type="date"
                required
                value={startsOn}
                onChange={(e) => {
                  setStartsOn(e.target.value);
                }}
              />
            </Field>
          </div>
          {draft.emails.map((m, i) => {
            const n = String(i + 1);
            const set = (change: Partial<typeof m>) => {
              setDraft({ ...draft, emails: changed(draft.emails, i, change) });
            };
            return (
              <fieldset key={`email${n}`}>
                <legend>Email {n}</legend>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={m.keep}
                    onChange={(e) => {
                      set({ keep: e.target.checked });
                    }}
                  />
                  Keep email {n}
                </label>
                {m.keep ? (
                  <>
                    <Field label={`Subject of email ${n}`}>
                      <input
                        required
                        maxLength={200}
                        value={m.subject}
                        onChange={(e) => {
                          set({ subject: e.target.value });
                        }}
                      />
                    </Field>
                    <Field label={`Text of email ${n}`}>
                      <textarea
                        required
                        rows={8}
                        value={m.body}
                        onChange={(e) => {
                          set({ body: e.target.value });
                        }}
                      />
                    </Field>
                    {dayField(`Days after the start, email ${n}`, m.day, (day) => {
                      set({ day });
                    })}
                  </>
                ) : null}
              </fieldset>
            );
          })}
          {draft.page === null ? null : (
            <PageDraft
              page={draft.page}
              forms={forms.data ?? []}
              formId={formId}
              onForm={setFormId}
              onChange={(page) => {
                setDraft({ ...draft, page });
              }}
            />
          )}
          {draft.posts.map((p, i) => {
            const n = String(i + 1);
            const set = (change: Partial<typeof p>) => {
              setDraft({ ...draft, posts: changed(draft.posts, i, change) });
            };
            return (
              <fieldset key={`post${n}`}>
                <legend>
                  Post {n}: {CHANNELS[p.channel] ?? p.channel}
                </legend>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={p.keep}
                    onChange={(e) => {
                      set({ keep: e.target.checked });
                    }}
                  />
                  Keep post {n}
                </label>
                {p.keep ? (
                  <>
                    <Field label={`Text of post ${n}`}>
                      <textarea
                        required
                        rows={4}
                        maxLength={3000}
                        value={p.text}
                        onChange={(e) => {
                          set({ text: e.target.value });
                        }}
                      />
                    </Field>
                    {dayField(`Days after the start, post ${n}`, p.day, (day) => {
                      set({ day });
                    })}
                  </>
                ) : null}
              </fieldset>
            );
          })}
          <p className="muted small">
            The emails become email templates, the page stays unpublished and the posts go on your
            calendar for you to post. You send or publish each one yourself.
          </p>
          <button type="submit" className="primary" disabled={save.busy || !kept}>
            Keep as drafts
          </button>
          <ErrorNote error={save.error} />
        </form>
      )}
    </Card>
  );
}

function PageDraft({
  page,
  forms,
  formId,
  onForm,
  onChange,
}: {
  page: NonNullable<Draft['page']>;
  forms: { id: string; name: string }[];
  formId: string;
  onForm: (id: string) => void;
  onChange: (page: NonNullable<Draft['page']>) => void;
}) {
  return (
    <fieldset>
      <legend>Page</legend>
      <label className="check">
        <input
          type="checkbox"
          checked={page.keep}
          onChange={(e) => {
            onChange({ ...page, keep: e.target.checked });
          }}
        />
        Keep the page
      </label>
      {page.keep ? (
        <>
          <Field label="Page title">
            <input
              required
              maxLength={200}
              value={page.title}
              onChange={(e) => {
                onChange({ ...page, title: e.target.value });
              }}
            />
          </Field>
          <Field label="Short description, for search engines">
            <input
              maxLength={300}
              value={page.description}
              onChange={(e) => {
                onChange({ ...page, description: e.target.value });
              }}
            />
          </Field>
          <Field label="Page text">
            <textarea
              required
              rows={6}
              value={page.text}
              onChange={(e) => {
                onChange({ ...page, text: e.target.value });
              }}
            />
          </Field>
          <Field label="Short points, one on each line">
            <textarea
              rows={4}
              value={page.points}
              onChange={(e) => {
                onChange({ ...page, points: e.target.value });
              }}
            />
          </Field>
          <Field label="Form on the page">
            <select
              value={formId}
              onChange={(e) => {
                onForm(e.target.value);
              }}
            >
              <option value="">No form</option>
              {forms.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </Field>
        </>
      ) : null}
    </fieldset>
  );
}

interface Advice {
  facts: { id: string; text: string }[];
  tooEarly: string[];
  steps: string[];
}

/** What the results mean and what to do next; the AI only puts it into words. */
export function CampaignMeaning({ id }: { id: string }) {
  const advice = useLoad<Advice>('campaignAdvice', { id });
  const [said, setSaid] = useState<{ text: string; facts: string[] }[] | null>(null);
  const explain = useAction();
  if (advice.data === null) return <ErrorNote error={advice.error} />;
  const { facts, tooEarly, steps } = advice.data;
  const list = (title: string, items: string[]) =>
    items.length === 0 ? null : (
      <>
        <h3>{title}</h3>
        <ul aria-label={title}>
          {items.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </>
    );
  return (
    <Card title="What this means">
      {said === null ? null : (
        <div role="status">
          {said.map((s) => (
            <div key={s.text}>
              <p>{s.text}</p>
              <p className="muted small">From your records: {s.facts.join(' ')}</p>
            </div>
          ))}
          <p className="muted small">
            Written by the AI on this computer. SAM left out any sentence with a number that is not
            in your records.
          </p>
        </div>
      )}
      {list(
        'The facts',
        facts.map((f) => f.text),
      )}
      {list('Too early to say', tooEarly)}
      {list('What to do next', steps)}
      {facts.length === 0 ? null : (
        <button
          type="button"
          disabled={explain.busy}
          onClick={() => {
            void explain.run(async () => {
              const r = await call<{ sentences: { text: string; facts: string[] }[] }>(
                'explainCampaign',
                { id },
              );
              setSaid(r.sentences);
            });
          }}
        >
          {explain.busy ? 'Reading…' : 'Explain it in words'}
        </button>
      )}
      <ErrorNote error={explain.error} />
    </Card>
  );
}

import { useState } from 'react';
import { call, day } from '../api.js';
import { ActionButton, CopyBox, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

interface Review {
  id: string;
  site: 'google' | 'facebook' | 'trustpilot' | 'other';
  author: string;
  stars: number | null;
  body: string;
  reviewedOn: string;
  url: string | null;
  fromEmail: boolean;
  answer: string | null;
  status: 'new' | 'approved' | 'answered';
  approvedByName: string | null;
  answeredAt: string | null;
  shown: boolean;
}

const SITES: Record<Review['site'], { label: string; open: string | null }> = {
  google: { label: 'Google', open: 'https://business.google.com/' },
  facebook: { label: 'Facebook', open: 'https://www.facebook.com/' },
  trustpilot: { label: 'Trustpilot', open: 'https://business.trustpilot.com/' },
  other: { label: 'Another site', open: null },
};

function ReviewForm({
  review,
  onDone,
}: {
  review: Review | null;
  onDone: (saved: boolean) => void;
}) {
  return (
    <SpecForm
      specs={[
        {
          key: 'site',
          label: 'Where it is',
          type: 'select',
          required: true,
          options: Object.entries(SITES).map(([value, s]) => ({ value, label: s.label })),
        },
        { key: 'author', label: 'Who wrote it', required: true },
        {
          key: 'stars',
          label: 'Stars',
          type: 'select',
          options: ['5', '4', '3', '2', '1'].map((n) => ({ value: n, label: n })),
        },
        { key: 'reviewedOn', label: 'Day', type: 'date', required: true },
        { key: 'body', label: 'What it says', type: 'textarea', wide: true },
        {
          key: 'url',
          label: 'Its own address (optional)',
          type: 'url',
          placeholder: 'https://',
          wide: true,
        },
      ]}
      initial={{
        site: review?.site ?? 'google',
        author: review?.fromEmail === true ? '' : (review?.author ?? ''),
        stars: review?.stars == null ? '' : String(review.stars),
        reviewedOn: review?.reviewedOn ?? '',
        body: review?.body ?? '',
        url: review?.url ?? '',
      }}
      submit="Save review"
      onCancel={() => {
        onDone(false);
      }}
      onSubmit={async (v) => {
        const text = (x: unknown) => (typeof x === 'string' ? x.trim() : '');
        await call('saveReview', {
          ...(review === null ? {} : { id: review.id }),
          review: {
            site: v.site,
            author: v.author,
            stars: text(v.stars) === '' ? null : Number(v.stars),
            body: text(v.body),
            reviewedOn: v.reviewedOn,
            url: text(v.url) === '' ? null : text(v.url),
          },
        });
        onDone(true);
      }}
    />
  );
}

function ReviewRow({ review: r, can, reload }: { review: Review; can: Can; reload: () => void }) {
  const [editing, setEditing] = useState(false);
  const [answer, setAnswer] = useState(r.answer ?? '');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useAction();
  const site = SITES[r.site];
  const open = r.url ?? site.open;
  const approved = r.status !== 'new' && answer.trim() === (r.answer ?? '');
  if (editing) {
    return (
      <li>
        <ReviewForm
          review={r}
          onDone={(saved) => {
            setEditing(false);
            if (saved) reload();
          }}
        />
      </li>
    );
  }
  return (
    <li>
      <p>
        <strong>{r.author}</strong>{' '}
        {r.stars === null ? null : (
          <span role="img" aria-label={`${String(r.stars)} of 5 stars`}>
            {'★'.repeat(r.stars)}
            {'☆'.repeat(5 - r.stars)}
          </span>
        )}{' '}
        <span className="muted small">
          {site.label}, {day(r.reviewedOn)}
        </span>{' '}
        {r.status === 'answered' ? (
          <Badge tone="good">answered</Badge>
        ) : r.status === 'approved' ? (
          <Badge tone="warn">approved, not up yet</Badge>
        ) : null}{' '}
        {r.shown ? <Badge tone="good">on your website</Badge> : null}
      </p>
      {r.fromEmail ? (
        <p className="muted small">
          From an email. Anyone can fake one, so compare it with the review itself, then correct it
          here.
        </p>
      ) : null}
      <p className="pre">{r.body === '' ? 'Stars only, no words.' : r.body}</p>
      {can('approveReviewAnswer') ? (
        <>
          <Field label={`Your answer to ${r.author}`}>
            <textarea
              rows={4}
              maxLength={4000}
              value={answer}
              onChange={(e) => {
                setAnswer(e.target.value);
                setCopied(false);
              }}
            />
          </Field>
          {warnings.map((w) => (
            <p key={w} className="error">
              {w}
            </p>
          ))}
          <div className="row">
            {can('draftReviewAnswer') && r.status === 'new' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    const d = await call<{ text: string; warnings: string[] }>(
                      'draftReviewAnswer',
                      { id: r.id },
                    );
                    setAnswer(d.text);
                    setWarnings(d.warnings);
                  });
                }}
              >
                {busy ? 'Writing…' : 'Write a draft for me'}
              </button>
            ) : null}
            {approved ? (
              <>
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    void navigator.clipboard.writeText(r.answer ?? '').then(() => {
                      setCopied(true);
                    });
                  }}
                >
                  {copied ? 'Copied' : 'Copy the answer'}
                </button>
                {open === null ? null : (
                  <a href={open} target="_blank" rel="noreferrer">
                    Open the review page
                  </a>
                )}
                {r.status === 'approved' ? (
                  <ActionButton
                    label="It is up"
                    run={() => call('markReviewAnswered', { id: r.id })}
                    done={reload}
                  />
                ) : null}
              </>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={busy || answer.trim() === ''}
                onClick={() => {
                  void run(() => call('approveReviewAnswer', { id: r.id, answer })).then((ok) => {
                    if (ok) {
                      setWarnings([]);
                      setAnswer(answer.trim());
                      reload();
                    }
                  });
                }}
              >
                Approve this answer
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setEditing(true);
              }}
            >
              Correct the review
            </button>
            {can('showReview') && !r.fromEmail ? (
              <ActionButton
                label={r.shown ? 'Take off my website' : 'Show on my website'}
                run={() => call('showReview', { id: r.id, on: !r.shown })}
                done={reload}
              />
            ) : null}
            <ActionButton
              label="Remove"
              confirm="Remove this review from SAM? It stays on the review site."
              run={() => call('deleteReview', { id: r.id })}
              done={reload}
            />
          </div>
        </>
      ) : r.answer === null ? null : (
        <p className="pre muted">{r.answer}</p>
      )}
      <ErrorNote error={error} />
    </li>
  );
}

/** Reviews people left, and answering them: SAM drafts, a person approves and puts it up. */
export function ReviewAnswers({ can }: { can: Can }) {
  const data = useLoad<{
    reviews: Review[];
    fromEmails: boolean;
    snippet: string | null;
    relayCan: boolean;
  }>('reviews');
  const [adding, setAdding] = useState(false);
  const [keeps, setKeeps] = useState<boolean | null>(null);
  const { busy, error, run } = useAction();
  if (data.data === null) return <ErrorNote error={data.error} />;
  const { reviews, fromEmails, snippet, relayCan } = data.data;
  return (
    <Card title="Answer reviews">
      <p className="muted">
        Paste a review, good or bad. You approve every answer and put it up on the review site
        yourself: SAM can’t post there.
      </p>
      {can('setKeepReviewEmails') ? (
        <label className="check">
          <input
            type="checkbox"
            checked={keeps ?? fromEmails}
            disabled={busy}
            onChange={(e) => {
              const on = e.target.checked;
              setKeeps(on);
              void run(() => call('setKeepReviewEmails', { on })).then((ok) => {
                if (!ok) setKeeps(null);
              });
            }}
          />
          Add reviews from the emails Google, Facebook and Trustpilot send to my mailbox
        </label>
      ) : null}
      <ErrorNote error={error} />
      {adding ? (
        <ReviewForm
          review={null}
          onDone={(saved) => {
            setAdding(false);
            if (saved) data.reload();
          }}
        />
      ) : can('saveReview') ? (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add a review
        </button>
      ) : null}
      {reviews.length === 0 ? (
        <Empty>No reviews yet.</Empty>
      ) : (
        <ul className="list" aria-label="Reviews">
          {reviews.map((r) => (
            <ReviewRow key={r.id} review={r} can={can} reload={data.reload} />
          ))}
        </ul>
      )}
      {!reviews.some((r) => r.shown) ? null : (
        <>
          <h3>Reviews on your website</h3>
          {snippet === null || !relayCan ? (
            <p className="muted">
              {snippet === null
                ? 'Connect the website relay in Settings first.'
                : 'Your website relay is from an older SAM. Update it in Settings first.'}
            </p>
          ) : (
            <CopyBox label="Paste this where the reviews should be" value={snippet} />
          )}
          <p className="muted small">
            They change by themselves when you pick others. Show good and less good ones: hiding bad
            reviews can be against the law.
          </p>
        </>
      )}
    </Card>
  );
}

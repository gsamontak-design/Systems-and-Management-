import { useState } from 'react';
import { boxTime, call, typedTime } from '../api.js';
import { Badge, Card, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { MarketingTabs } from './Marketing.js';
import { CHANNELS, extrasOf, PostExtrasFields, type PostExtras } from './SocialPost.js';
import { locale } from '../language.js';

type Can = (op: string) => boolean;

interface CalendarItem {
  at: string;
  kind: 'post' | 'email' | 'automation';
  title: string;
  open: string | null;
  done: boolean;
  postId?: string;
  /** What went wrong with putting a post up. */
  problem?: string;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** "2026-12-04" for a square of the calendar. */
function dayKey(d: Date): string {
  return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The marketing calendar: social posts, planned and sent emails, and scheduled automations. */
export function MarketingCalendar({ can }: { can: Can }) {
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const first = new Date(month);
  // Weeks start on Monday.
  first.setDate(1 - ((month.getDay() + 6) % 7));
  const days = Array.from({ length: 42 }, (_, i) => {
    const d = new Date(first);
    d.setDate(first.getDate() + i);
    return d;
  });
  const end = new Date(first);
  end.setDate(first.getDate() + 42);
  const items = useLoad<CalendarItem[]>('marketingCalendar', {
    from: typedTime(`${dayKey(first)}T00:00`),
    to: typedTime(`${dayKey(end)}T00:00`),
  });
  const byDay = new Map<string, CalendarItem[]>();
  for (const it of items.data ?? []) {
    const k = boxTime(it.at).slice(0, 10);
    byDay.set(k, [...(byDay.get(k) ?? []), it]);
  }
  const action = useAction();
  const today = boxTime(new Date()).slice(0, 10);
  const move = (n: number) => {
    setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));
  };
  return (
    <>
      <Header title="Marketing" />
      <MarketingTabs current="calendar" can={can} />
      <div className="row between">
        <button
          type="button"
          onClick={() => {
            move(-1);
          }}
        >
          ← Earlier
        </button>
        <h2>{month.toLocaleDateString(locale(), { month: 'long', year: 'numeric' })}</h2>
        <button
          type="button"
          onClick={() => {
            move(1);
          }}
        >
          Later →
        </button>
      </div>
      <ErrorNote error={items.error ?? action.error} />
      <div className="calendar" role="grid" aria-label="Marketing calendar">
        {WEEKDAYS.map((w) => (
          <div key={w} className="calendar-head" role="columnheader">
            {w}
          </div>
        ))}
        {days.map((d) => {
          const k = dayKey(d);
          return (
            <div
              key={k}
              role="gridcell"
              aria-label={d.toDateString()}
              className={`calendar-day${d.getMonth() === month.getMonth() ? '' : ' other'}${k === today ? ' today' : ''}`}
            >
              <span className="calendar-date">{d.getDate()}</span>
              {(byDay.get(k) ?? []).map((it, i) => (
                <div key={i} className={`calendar-item ${it.kind}${it.done ? ' done' : ''}`}>
                  {it.open === null ? (
                    <span title={it.title}>{it.title}</span>
                  ) : (
                    <a href={`#/${it.open}`} title={it.title}>
                      {it.title}
                    </a>
                  )}
                  {it.problem === undefined ? null : (
                    <span title={it.problem}>
                      <Badge tone="bad">please check</Badge>
                    </span>
                  )}
                  {it.postId !== undefined && !it.done && can('markPosted') ? (
                    <button
                      type="button"
                      className="link"
                      aria-label={`Mark posted: ${it.title}`}
                      onClick={() => {
                        void action
                          .run(() => call('markPosted', { id: it.postId }))
                          .then(items.reload);
                      }}
                    >
                      ✓
                    </button>
                  ) : null}
                  {it.postId !== undefined && can('deleteSocialPost') ? (
                    <button
                      type="button"
                      className="link"
                      aria-label={`Remove post: ${it.title}`}
                      onClick={() => {
                        void action
                          .run(() => call('deleteSocialPost', { id: it.postId }))
                          .then(items.reload);
                      }}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p className="muted small">
        Open a social post to let SAM put it up at its time, or to put it up yourself; tick ✓ once
        posted. Planned emails come from “Send at” on an email; scheduled automations show their
        next run.
      </p>
      {can('createSocialPost') ? <PlanPost can={can} onDone={items.reload} /> : null}
    </>
  );
}

function PlanPost({ can, onDone }: { can: Can; onDone: () => void }) {
  const [channel, setChannel] = useState<string>('facebook');
  const [text, setText] = useState('');
  const [link, setLink] = useState('');
  const [at, setAt] = useState('');
  const [about, setAbout] = useState('');
  const none: PostExtras = { pictureId: null, pictureAlt: '', campaignId: '' };
  const [extras, setExtras] = useState(none);
  const [round, setRound] = useState(0);
  const action = useAction();
  return (
    <Card title="Plan a social post">
      <div className="row">
        <Field label="Where">
          <select
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value);
            }}
          >
            {CHANNELS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="When">
          <input
            type="datetime-local"
            value={at}
            onChange={(e) => {
              setAt(e.target.value);
            }}
          />
        </Field>
      </div>
      {can('draftSocialPost') ? (
        <div className="row add-row">
          <input
            aria-label="What the post is about"
            placeholder="Or let the local AI write it: e.g. our new spring bouquets, 10% off this week"
            value={about}
            onChange={(e) => {
              setAbout(e.target.value);
            }}
          />
          <button
            type="button"
            disabled={about.trim() === '' || action.busy}
            onClick={() => {
              void action.run(async () => {
                const r = await call<{ text: string }>('draftSocialPost', { about, channel });
                setText(r.text);
              });
            }}
          >
            {action.busy ? 'Writing…' : 'Write it for me'}
          </button>
        </div>
      ) : null}
      <Field label="Post">
        <textarea
          aria-label="Post text"
          rows={4}
          maxLength={3000}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </Field>
      <Field label="Link (optional)">
        <input
          type="url"
          value={link}
          placeholder="https://"
          onChange={(e) => {
            setLink(e.target.value);
          }}
        />
      </Field>
      <PostExtrasFields key={round} value={extras} can={can} onChange={setExtras} />
      <button
        type="button"
        className="primary"
        disabled={text.trim() === '' || at === '' || action.busy}
        onClick={() => {
          void action
            .run(() =>
              call('createSocialPost', {
                post: {
                  channel,
                  text,
                  plannedFor: typedTime(at),
                  ...(link.trim() === '' ? {} : { link: link.trim() }),
                  ...extrasOf(extras),
                },
              }),
            )
            .then((ok) => {
              if (ok) {
                setText('');
                setLink('');
                setAbout('');
                setExtras(none);
                setRound((n) => n + 1);
              }
              onDone();
            });
        }}
      >
        Plan post
      </button>
      <ErrorNote error={action.error} />
    </Card>
  );
}

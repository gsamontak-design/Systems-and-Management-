import { useState } from 'react';
import { call, type Ticket } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, go, useAction, useLoad } from '../ui.js';
import { say } from '../language.js';

type Can = (op: string) => boolean;

/** core's TicketHint: what the local AI makes of the customer's last message. */
export interface TicketHint {
  mood: 'calm' | 'worried' | 'upset' | 'angry';
  intent: 'question' | 'problem' | 'complaint' | 'cancel' | 'buy' | 'thanks' | 'other';
  dismissed: boolean;
}

const WANTS: Record<TicketHint['intent'], string | null> = {
  question: 'has a question',
  problem: 'has a problem',
  complaint: 'has a complaint',
  cancel: 'may want to cancel',
  buy: 'may want to buy',
  thanks: 'says thanks',
  other: null,
};
const says = (h: TicketHint) =>
  [`seems ${h.mood}`, WANTS[h.intent]]
    .filter((x) => x !== null)
    .map((x) => say(x))
    .join(', ');
const strong = (h: TicketHint) =>
  h.mood === 'upset' || h.mood === 'angry' || h.intent === 'cancel' || h.intent === 'complaint';

/** In the list: only what may need someone sooner. */
export function MoodBadge({ hint }: { hint: TicketHint | undefined }) {
  return hint === undefined || !strong(hint) ? null : (
    <Badge tone="warn">AI&rsquo;s guess: {says(hint)}</Badge>
  );
}

/** On the ticket: the guess, and a way to say it is wrong. */
export function MoodNote({
  id,
  hint,
  can,
  saved,
}: {
  id: string;
  hint: TicketHint | null;
  can: Can;
  saved: () => void;
}) {
  if (hint === null || hint.dismissed) return null;
  return (
    <p className="row">
      <Badge tone={strong(hint) ? 'warn' : 'plain'}>The customer {says(hint)}</Badge>
      <span className="muted small">The AI&rsquo;s guess. It can be wrong.</span>
      {can('dismissTicketHint') ? (
        <ActionButton
          label="Not right"
          run={() => call('dismissTicketHint', { id })}
          done={saved}
        />
      ) : null}
    </p>
  );
}

/** core's TicketGroup. */
interface Short {
  id: string;
  number: number;
  subject: string;
}
interface Group {
  about: string;
  main: Short;
  others: Short[];
}

/** What the local AI can notice in the list of tickets. People decide. */
export function TicketAiCard({ can, changed }: { can: Can; changed: () => void }) {
  const mood = useLoad<{ on: boolean }>(can('ticketMoodSetting') ? 'ticketMoodSetting' : null);
  const [on, setOn] = useState<boolean | null>(null);
  const [found, setFound] = useState<{ groups: Group[]; looked: number } | null>(null);
  const action = useAction();
  if (!can('findTicketGroups') && !can('setTicketMood')) return null;
  return (
    <Card title="Let the AI help you sort">
      {can('findTicketGroups') ? (
        <div className="row">
          <button
            type="button"
            disabled={action.busy}
            onClick={() => {
              void action.run(async () => {
                setFound(await call('findTicketGroups', {}));
              });
            }}
          >
            {action.busy ? 'Looking…' : 'Find tickets about the same problem'}
          </button>
          <span className="muted">Nothing is linked until you say so.</span>
        </div>
      ) : null}
      <ErrorNote error={action.error ?? mood.error} />
      {found === null ? null : (
        <div role="status">
          {found.groups.length === 0 ? (
            <p>Looked at {found.looked} open tickets and found none that belong together.</p>
          ) : null}
        </div>
      )}
      {found?.groups.map((g) => (
        <GroupForm
          key={g.main.id}
          group={g}
          done={() => {
            setFound({ ...found, groups: found.groups.filter((x) => x !== g) });
            changed();
          }}
          drop={() => {
            setFound({ ...found, groups: found.groups.filter((x) => x !== g) });
          }}
        />
      ))}
      {can('setTicketMood') && mood.data !== null ? (
        <label className="check">
          <input
            type="checkbox"
            checked={on ?? mood.data.on}
            onChange={(e) => {
              const next = e.target.checked;
              setOn(next);
              void action
                .run(() => call('setTicketMood', { on: next }))
                .then((ok) => {
                  if (!ok) setOn(!next);
                  changed();
                });
            }}
          />
          Let the AI guess how customers feel and what they want. It reads on this computer, it can
          be wrong, and it never changes a ticket.
        </label>
      ) : null}
    </Card>
  );
}

function GroupForm({ group, done, drop }: { group: Group; done: () => void; drop: () => void }) {
  const [picked, setPicked] = useState(group.others.map((t) => t.id));
  const action = useAction();
  return (
    <fieldset className="filter-rules">
      <legend>{group.about === '' ? 'The same problem?' : group.about}</legend>
      <p>
        Main ticket:{' '}
        <a href={`#/tickets/${group.main.id}`}>
          #{group.main.number} {group.main.subject}
        </a>
      </p>
      {group.others.map((t) => (
        <label key={t.id} className="check">
          <input
            type="checkbox"
            checked={picked.includes(t.id)}
            onChange={(e) => {
              setPicked(e.target.checked ? [...picked, t.id] : picked.filter((x) => x !== t.id));
            }}
          />
          <a href={`#/tickets/${t.id}`}>
            #{t.number} {t.subject}
          </a>
        </label>
      ))}
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={picked.length === 0 || action.busy}
          onClick={() => {
            void action
              .run(() => call('linkTicketGroup', { mainId: group.main.id, ticketIds: picked }))
              .then((ok) => {
                if (ok) done();
              });
          }}
        >
          Link the ticked ones
        </button>
        <button type="button" onClick={drop}>
          They are different
        </button>
      </div>
      <ErrorNote error={action.error} />
    </fieldset>
  );
}

/** On a solved ticket: turn the answer into a help article, for a person to read and publish. */
export function ArticleFromTicket({ ticket, can }: { ticket: Ticket; can: Can }) {
  const [draft, setDraft] = useState<{
    title: string;
    body: string;
    similar: { id: string; title: string }[];
    warnings: string[];
  } | null>(null);
  const action = useAction();
  const solved = ticket.status === 'solved' || ticket.status === 'closed';
  if (!solved || !can('draftTicketArticle') || !can('createArticle')) return null;
  return (
    <Card title="Would this help others?">
      {draft === null ? (
        <div className="row">
          <button
            type="button"
            disabled={action.busy}
            onClick={() => {
              void action.run(async () => {
                setDraft(await call('draftTicketArticle', { id: ticket.id }));
              });
            }}
          >
            {action.busy ? 'Writing…' : 'Draft a help article with AI'}
          </button>
          <span className="muted">You read it and publish it. Nothing goes online by itself.</span>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              const a = await call<{ id: string }>('createArticle', {
                article: { title: draft.title, body: draft.body, category: null, tags: [] },
              });
              go(`/help/${a.id}`);
            });
          }}
        >
          <p className="notice">
            SAM took out the names, addresses and numbers it knows, shown as […]. Read it for
            anything else about this customer before you save.
          </p>
          {draft.warnings.map((w) => (
            <p key={w} className="muted">
              {w}
            </p>
          ))}
          {draft.similar.length === 0 ? null : (
            <p>
              You may have this already:{' '}
              {draft.similar.map((s) => (
                <span key={s.id}>
                  <a href={`#/help/${s.id}`}>{s.title}</a>{' '}
                </span>
              ))}
            </p>
          )}
          <Field label="Article title">
            <input
              value={draft.title}
              maxLength={200}
              onChange={(e) => {
                setDraft({ ...draft, title: e.target.value });
              }}
            />
          </Field>
          <Field label="Article text">
            <textarea
              rows={10}
              value={draft.body}
              onChange={(e) => {
                setDraft({ ...draft, body: e.target.value });
              }}
            />
          </Field>
          <div className="row">
            <button
              type="submit"
              className="primary"
              disabled={draft.title.trim() === '' || draft.body.trim() === '' || action.busy}
            >
              Save as a draft
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
              }}
            >
              Throw away
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

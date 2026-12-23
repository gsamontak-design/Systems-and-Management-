import { useState } from 'react';
import { call } from '../api.js';
import { Badge, Card, Empty, ErrorNote, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;

/** core's SuggestedChange. */
export interface SuggestedChange {
  id: string;
  summary: string;
  status: 'waiting' | 'applied' | 'declined' | 'failed';
  result: string | null;
  origin: 'call' | 'email' | 'quality' | 'progress';
  sentence: string | null;
  noteId: string | null;
  contactId: string | null;
  companyId: string | null;
  dealId: string | null;
  alone: boolean;
  createdAt: string;
}

const DONE = { applied: 'Saved', declined: 'Declined', failed: 'Not saved' } as const;

/** What SAM proposes, each with where it comes from, to agree with one by one or all at once. */
export function SuggestionList({
  items,
  can,
  changed,
}: {
  items: SuggestedChange[];
  can: Can;
  changed: () => void;
}) {
  const { busy, error, run } = useAction();
  const [result, setResult] = useState<string | null>(null);
  const waiting = items.filter((i) => i.status === 'waiting');
  const decide = async (list: SuggestedChange[], approve: boolean) => {
    const problems: string[] = [];
    // One after the other: a new contact has to be there before the tasks for them.
    for (const { id } of list) {
      const r = await call<{ status: string; result: string | null }>('decideChange', {
        id,
        approve,
      });
      if (r.status === 'failed') problems.push(r.result ?? 'One could not be saved.');
    }
    const done = list.length - problems.length;
    setResult(
      [
        ...(done > 0 || !approve ? [`${String(done)} ${approve ? 'saved' : 'declined'}.`] : []),
        ...problems,
      ].join(' '),
    );
  };
  const both = (list: SuggestedChange[], approve: boolean) => {
    void run(() => decide(list, approve)).then(changed);
  };
  return (
    <>
      <ErrorNote error={error} />
      {waiting.length > 1 && can('decideChange') ? (
        <div className="row add-row">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              both(waiting, true);
            }}
          >
            Approve all {waiting.length}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              both(waiting, false);
            }}
          >
            Decline all
          </button>
        </div>
      ) : null}
      {result === null ? null : <p role="status">{result}</p>}
      <ul className="list">
        {items.map((s) => (
          <li key={s.id} className="row between">
            <span>
              <strong>{s.summary}</strong>
              {s.sentence === null ? null : (
                <>
                  <br />
                  <span className="muted small">
                    {s.origin === 'quality' ? s.sentence : `From: “${s.sentence}”`}
                  </span>
                </>
              )}
              {s.result === null ? null : (
                <>
                  <br />
                  <span className="small">{s.result}</span>
                </>
              )}
            </span>
            {s.status !== 'waiting' ? (
              <Badge
                tone={s.status === 'applied' ? 'good' : s.status === 'failed' ? 'bad' : 'plain'}
              >
                {s.alone ? 'Saved by itself' : DONE[s.status]}
              </Badge>
            ) : can('decideChange') ? (
              <span className="row">
                <button
                  type="button"
                  className="primary"
                  aria-label={`Approve: ${s.summary}`}
                  disabled={busy}
                  onClick={() => {
                    both([s], true);
                  }}
                >
                  Approve
                </button>
                <button
                  type="button"
                  aria-label={`Decline: ${s.summary}`}
                  disabled={busy}
                  onClick={() => {
                    both([s], false);
                  }}
                >
                  Decline
                </button>
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/** What waits for a yes for one contact, company or deal. Hidden when there is nothing. */
export function RecordSuggestions({
  about,
  can,
  changed,
}: {
  about: { contactId?: string; companyId?: string; dealId?: string };
  can: Can;
  changed: () => void;
}) {
  const list = useLoad<{ items: SuggestedChange[] }>('suggestions', {
    about: { ...about, waiting: true },
  });
  // Stays after the last answer, so that what happened can be read.
  const [answered, setAnswered] = useState(false);
  if (list.data === null || (list.data.items.length === 0 && !answered)) return null;
  return (
    <Card title="SAM suggests">
      <SuggestionList
        items={list.data.items}
        can={can}
        changed={() => {
          setAnswered(true);
          list.reload();
          changed();
        }}
      />
    </Card>
  );
}

/** On the Data quality screen: fixes SAM can work out by itself. */
export function SuggestedFixes({ can, changed }: { can: Can; changed: () => void }) {
  const list = useLoad<{ items: SuggestedChange[]; total: number }>('suggestions', {
    about: { origin: 'quality', waiting: true },
  });
  const { busy, error, run } = useAction();
  const [found, setFound] = useState<string | null>(null);
  return (
    <Card title="Suggested fixes">
      <p className="muted">
        SAM can work out some fixes from your other records: a mistyped email, a name in capitals,
        the company someone works for, a missing owner. Nothing changes until you agree.
      </p>
      <ErrorNote error={error ?? list.error} />
      {can('findFixes') ? (
        <div className="row add-row">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                const r = await call<{ found: number; more: boolean }>('findFixes');
                setFound(
                  r.found === 0
                    ? 'Nothing new to fix.'
                    : `${String(r.found)} new ${r.found === 1 ? 'fix' : 'fixes'} found${r.more ? '. Look again after these for more' : ''}.`,
                );
                list.reload();
              });
            }}
          >
            {busy ? 'Looking…' : 'Look for fixes'}
          </button>
          {found === null ? null : <span role="status">{found}</span>}
        </div>
      ) : null}
      {list.data === null ? null : (
        <SuggestionList
          items={list.data.items}
          can={can}
          changed={() => {
            list.reload();
            changed();
          }}
        />
      )}
    </Card>
  );
}

interface KeepSetting {
  field: string;
  label: string;
  choice: 'off' | 'ask' | 'save';
  maySave: boolean;
  hasField: boolean;
}

/** What SAM does with a new phone, job, address or company it sees in an email. */
export function KeepCurrentCard({ can, changed }: { can: Can; changed: () => void }) {
  const settings = useLoad<KeepSetting[]>('keepCurrent');
  const waiting = useLoad<{ items: SuggestedChange[] }>('suggestions', {
    about: { origin: 'email', waiting: true },
  });
  const [picked, setPicked] = useState<Record<string, string>>({});
  const { busy, error, run } = useAction();
  const edit = can('saveKeepCurrent');
  return (
    <Card title="Details that keep up to date">
      <p className="muted">
        When a contact’s email shows a new phone, job title, address or company, in the signature or
        a sentence such as “my new number is”, SAM suggests it here with the line it saw. Saved by
        itself, it can still be undone in the contact’s history. What is said in a call always waits
        for your yes.
      </p>
      <ErrorNote error={error ?? settings.error} />
      {settings.data === null ? (
        <Loading what="your choices" />
      ) : (
        <ul className="list">
          {settings.data.map((s) => (
            <li key={s.field} className="row between">
              <span>New {s.label}</span>
              {s.hasField ? (
                <select
                  aria-label={`New ${s.label}`}
                  value={picked[s.field] ?? s.choice}
                  disabled={!edit}
                  onChange={(e) => {
                    const choice = e.target.value;
                    setPicked((p) => ({ ...p, [s.field]: choice }));
                    void run(() => call('saveKeepCurrent', { field: s.field, choice }));
                  }}
                >
                  <option value="ask">Ask me first</option>
                  {s.maySave ? <option value="save">Save by itself</option> : null}
                  <option value="off">Leave it</option>
                </select>
              ) : edit ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void run(() => call('addKeepField', { field: s.field })).then(settings.reload);
                  }}
                >
                  Add a field for the {s.label}
                </button>
              ) : (
                <span className="muted">Contacts have no field for it yet</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {waiting.data === null ? null : (
        <>
          {waiting.data.items.length === 0 ? null : <h3>Seen in emails</h3>}
          <SuggestionList
            items={waiting.data.items}
            can={can}
            changed={() => {
              waiting.reload();
              changed();
            }}
          />
        </>
      )}
    </Card>
  );
}

interface Rule {
  stageId: string;
  whenText: string;
  automatic: boolean;
}

/** When a deal is ready for each stage, in the owner's own words. */
export function ProgressRules({
  stages,
  done,
}: {
  stages: { id: string; name: string; outcome: string }[];
  done: () => void;
}) {
  const saved = useLoad<Rule[]>('dealProgressRules');
  const [draft, setDraft] = useState<Record<string, Rule>>({});
  const { busy, error, run } = useAction();
  if (saved.data === null) return <Loading what="the rules" />;
  const rules = saved.data;
  const of = (stageId: string): Rule =>
    draft[stageId] ??
    rules.find((r) => r.stageId === stageId) ?? { stageId, whenText: '', automatic: false };
  const set = (stageId: string, patch: Partial<Rule>) => {
    setDraft((d) => ({ ...d, [stageId]: { ...of(stageId), ...patch } }));
  };
  const later = stages.slice(1).filter((s) => s.outcome !== 'lost');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          for (const rule of Object.values(draft)) await call('saveDealProgressRule', { rule });
        }).then((ok) => {
          if (ok) done();
        });
      }}
    >
      <p className="muted">
        Say in your own words what has to happen for a deal to be ready for a stage. After an email
        or call notes, the AI on this computer looks whether it did, and suggests the move with the
        sentence it saw. What a stage needs filled in still has to be there.
      </p>
      <ErrorNote error={error ?? saved.error} />
      <ul className="list">
        {later.map((s) => (
          <li key={s.id}>
            <label className="field">
              <span>Ready for {s.name} when</span>
              <input
                value={of(s.id).whenText}
                maxLength={500}
                placeholder="They ask for a quote"
                onChange={(e) => {
                  set(s.id, { whenText: e.target.value });
                }}
              />
            </label>
            {s.outcome === 'open' ? (
              <label className="check">
                <input
                  type="checkbox"
                  checked={of(s.id).automatic}
                  onChange={(e) => {
                    set(s.id, { automatic: e.target.checked });
                  }}
                />{' '}
                Move deals to {s.name} without asking me
              </label>
            ) : (
              <span className="muted small">Closing a deal always waits for your yes.</span>
            )}
          </li>
        ))}
      </ul>
      {later.length === 0 ? <Empty>This pipeline has no later stages.</Empty> : null}
      <button type="submit" className="primary" disabled={busy || Object.keys(draft).length === 0}>
        Save when deals move
      </button>
    </form>
  );
}

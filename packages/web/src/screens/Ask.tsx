import { useRef, useState } from 'react';
import { call, type PlannedChange } from '../api.js';
import type { Definition } from '../flow.js';
import { ErrorNote, Header, useAction } from '../ui.js';
import { FlowPreview } from './Automations.js';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  changes?: PlannedChange[];
  done?: string[];
}

const EXAMPLES = [
  'What needs doing today?',
  'Who are my hottest leads?',
  'Remind me to call Ann tomorrow',
  'When someone fills in the contact form, wait a day then create a task to call them',
];

/** Chat with the local AI. It looks things up freely, but changes wait for "Do it". */
export function Ask({ can }: { can: (op: string) => boolean }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const { busy, error, run } = useAction();
  const end = useRef<HTMLDivElement>(null);

  const send = (request: string) => {
    const history = turns.slice(-10).map((t) => ({ role: t.role, content: t.content }));
    setTurns((t) => [...t, { role: 'user', content: request }]);
    setText('');
    void run(async () => {
      const a = await call<{ reply: string; changes: PlannedChange[] }>('ask', {
        request,
        history,
      });
      setTurns((t) => [...t, { role: 'assistant', content: a.reply, changes: a.changes }]);
      setTimeout(() => end.current?.scrollIntoView({ behavior: 'smooth' }), 0);
    });
  };

  return (
    <>
      <Header title="Ask SAM" />
      <p className="muted">
        SAM’s AI runs on this computer. It can look anything up; anything it would change waits for
        you to press <strong>Do it</strong>.
      </p>
      <div className="chat">
        {turns.length === 0 ? (
          <div className="examples">
            {EXAMPLES.map((e) => (
              <button
                key={e}
                type="button"
                className="chip"
                onClick={() => {
                  send(e);
                }}
              >
                {e}
              </button>
            ))}
          </div>
        ) : null}
        {turns.map((t, i) => (
          <div key={i} className={`bubble ${t.role}`}>
            <p>{t.content}</p>
            {t.changes !== undefined && t.changes.length > 0 ? (
              <Changes
                changes={t.changes}
                canApply={can('applyChanges')}
                onApplied={(done) => {
                  setTurns((all) => all.map((x, n) => (n === i ? { ...x, done } : x)));
                }}
                done={t.done}
              />
            ) : null}
          </div>
        ))}
        {busy ? <div className="bubble assistant muted">Thinking…</div> : null}
        <div ref={end} />
      </div>
      <ErrorNote error={error} />
      <form
        className="ask-box"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() !== '') send(text.trim());
        }}
      >
        <input
          aria-label="Ask SAM"
          placeholder="Ask, or tell SAM what to do…"
          value={text}
          maxLength={4000}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        <button type="submit" className="primary" disabled={busy || text.trim() === ''}>
          Send
        </button>
      </form>
    </>
  );
}

function Changes({
  changes,
  canApply,
  onApplied,
  done,
}: {
  changes: PlannedChange[];
  canApply: boolean;
  onApplied: (done: string[]) => void;
  done: string[] | undefined;
}) {
  const [picked, setPicked] = useState(() => new Set(changes.map((c) => c.id)));
  const [preview, setPreview] = useState<Definition | null>(null);
  const { busy, error, run } = useAction();
  if (done !== undefined) {
    return (
      <ul className="changes done">
        {done.map((d) => (
          <li key={d}>✓ {d}</li>
        ))}
      </ul>
    );
  }
  return (
    <div className="changes">
      <p className="muted">SAM would like to:</p>
      <ul>
        {changes.map((c) => (
          <li key={c.id}>
            <label className="row">
              <input
                type="checkbox"
                checked={picked.has(c.id)}
                onChange={() => {
                  const next = new Set(picked);
                  if (next.has(c.id)) next.delete(c.id);
                  else next.add(c.id);
                  setPicked(next);
                }}
              />
              {c.summary}
            </label>
            {c.tool === 'draft_workflow' ? (
              <button
                type="button"
                className="link"
                onClick={() => {
                  void run(async () => {
                    setPreview(await call<Definition>('recipeToWorkflow', { recipe: c.args }));
                  });
                }}
              >
                Show it on the canvas
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {preview === null ? null : <FlowPreview definition={preview} />}
      <ErrorNote error={error} />
      {canApply ? (
        <button
          type="button"
          className="primary"
          disabled={busy || picked.size === 0}
          onClick={() => {
            void run(async () => {
              const chosen = changes
                .filter((c) => picked.has(c.id))
                .map((c) => ({ tool: c.tool, args: c.args }));
              const result = await call<{ summary: string }[]>('applyChanges', { changes: chosen });
              onApplied(result.map((r) => r.summary));
            });
          }}
        >
          Do it
        </button>
      ) : (
        <p className="muted">Your role can look but not make changes.</p>
      )}
    </div>
  );
}

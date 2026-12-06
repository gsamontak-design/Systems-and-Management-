import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ArrowUp, Check, Sparkles, X } from 'lucide-react';
import { call, type PlannedChange } from './api.js';
import type { Definition } from './flow.js';
import { ErrorNote, useAction } from './ui.js';
import { FlowPreview } from './screens/Automations.js';
import { AiSetup } from './screens/Connections.js';
import { Mascot, type Mood } from './mascot.js';

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  changes?: PlannedChange[];
  done?: string[];
}

/** Strong ease-out (Emil Kowalski's UI curve): starts fast, so it feels instant. */
export const EASE_OUT = [0.23, 1, 0.32, 1] as const;

/** What the helper suggests on each screen. Screens not listed get the general ones. */
const SUGGESTIONS: Record<string, string[]> = {
  general: [
    'What needs doing today?',
    'Who are my hottest leads?',
    'Remind me to call Ann tomorrow',
    'When someone fills in the contact form, wait a day then create a task to call them',
  ],
  contacts: [
    'Who are my hottest leads?',
    'Which contacts have not heard from us in a month?',
    'Add a note to my newest contact',
  ],
  companies: ['Which companies have open deals?', 'Who works at my biggest customer?'],
  lists: ['Make a list of leads who opened my last email', 'How many people are on each list?'],
  emails: [
    'Write a welcome email for new leads',
    'Which email did best last month?',
    'Plan a newsletter for next week',
  ],
  campaigns: ['How is my latest campaign doing?', 'Which campaign brought in the most deals?'],
  forms: ['Who filled in a form this week?', 'Follow up with everyone who filled in a form'],
  deals: [
    'Which deals are stuck?',
    'Who should I follow up with this week?',
    'What will close this month?',
  ],
  tasks: ['What needs doing today?', 'Remind me to call Ann tomorrow', 'What is overdue?'],
  tickets: ['Which tickets are waiting longest?', 'Summarise open support tickets'],
  chats: ['Which chats need a reply?'],
  money: ['Who owes me money?', 'Which invoices are overdue?', 'How much did we earn this month?'],
  quotes: ['Which quotes are still waiting for an answer?'],
  reports: ['How did this month compare with last month?', 'Where do my best leads come from?'],
  automations: [
    'When someone fills in the contact form, wait a day then create a task to call them',
    'When a deal is won, send a thank-you email',
    'Which automations ran today?',
  ],
  calendar: ['What is going out this week?', 'Plan social posts for the launch'],
};

export function suggestionsFor(screen: string): string[] {
  return SUGGESTIONS[screen] ?? SUGGESTIONS.general ?? [];
}

/** One conversation with the local AI. It looks things up freely; changes wait for "Do it". */
export function useChat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const { busy, error, run } = useAction();
  const send = (request: string) => {
    const history = turns.slice(-10).map((t) => ({ role: t.role, content: t.content }));
    setTurns((t) => [...t, { role: 'user', content: request }]);
    void run(async () => {
      const a = await call<{ reply: string; changes: PlannedChange[] }>('ask', {
        request,
        history,
      });
      setTurns((t) => [...t, { role: 'assistant', content: a.reply, changes: a.changes }]);
    });
  };
  const markDone = (i: number, done: string[]) => {
    setTurns((all) => all.map((x, n) => (n === i ? { ...x, done } : x)));
  };
  return { turns, busy, error, send, markDone };
}

/** The mascot's mood follows the conversation: thinking while busy, happy once changes are done. */
function useMood(busy: boolean, turns: Turn[], typing: boolean): Mood {
  const [cheer, setCheer] = useState(false);
  const doneCount = turns.filter((t) => t.done !== undefined).length;
  useEffect(() => {
    if (doneCount === 0) return;
    setCheer(true);
    const t = setTimeout(() => {
      setCheer(false);
    }, 1600);
    return () => {
      clearTimeout(t);
    };
  }, [doneCount]);
  if (busy) return 'thinking';
  if (cheer) return 'happy';
  if (typing) return 'listening';
  return 'idle';
}

/**
 * The chat with SAM's AI: conversation, suggestions and the message box.
 * `label` names the message box, so two chats never share a name.
 */
export function ChatPanel({
  can,
  suggestions,
  label,
  compact = false,
  greeting,
}: {
  can: (op: string) => boolean;
  suggestions: string[];
  label: string;
  compact?: boolean;
  greeting?: string;
}) {
  const chat = useChat();
  const [text, setText] = useState('');
  const [typing, setTyping] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const mood = useMood(chat.busy, chat.turns, typing && text !== '');
  const reduce = useReducedMotion() === true;

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [chat.turns.length, chat.busy, reduce]);

  // Get the AI ready while the person types, so the first answer comes sooner.
  const canAsk = can('ask');
  useEffect(() => {
    if (canAsk) void call('aiWarm').catch(() => undefined);
  }, [canAsk]);

  const submit = (request: string) => {
    if (request.trim() === '') return;
    chat.send(request.trim());
    setText('');
  };

  return (
    <div className={`ai-chat${compact ? ' compact' : ''}${chat.busy ? ' thinking' : ''}`}>
      <div className="ai-hello">
        <Mascot mood={mood} size={compact ? 52 : 88} />
        <div>
          <strong>{greeting ?? 'Hi, I’m Systems and Management AI'}</strong>
          <p className="muted small">
            {chat.busy
              ? 'Thinking…'
              : 'I run on this computer. I can look anything up; changes wait for you to press Do it.'}
          </p>
        </div>
      </div>
      <div className="chat" aria-live="polite">
        {chat.turns.length === 0 ? (
          <div className="examples">
            {suggestions.map((e) => (
              <button
                key={e}
                type="button"
                className="chip"
                onClick={() => {
                  submit(e);
                }}
              >
                <Sparkles aria-hidden="true" size={14} />
                {e}
              </button>
            ))}
          </div>
        ) : null}
        {chat.turns.map((t, i) => (
          <div key={i} className={`bubble ${t.role}`}>
            <p>{t.content}</p>
            {t.changes !== undefined && t.changes.length > 0 ? (
              <Changes
                changes={t.changes}
                canApply={can('applyChanges')}
                onApplied={(done) => {
                  chat.markDone(i, done);
                }}
                done={t.done}
              />
            ) : null}
          </div>
        ))}
        {chat.busy ? (
          <div className="bubble assistant typing" aria-label="Thinking">
            <span />
            <span />
            <span />
          </div>
        ) : null}
        <div ref={end} />
      </div>
      {chat.turns.length === 0 || /isn't set up yet|still getting ready/.test(chat.error ?? '') ? (
        <AiSetup />
      ) : null}
      <ErrorNote error={chat.error} />
      <form
        className="ask-box"
        onSubmit={(e) => {
          e.preventDefault();
          submit(text);
        }}
      >
        <input
          aria-label={label}
          placeholder="Ask, or tell SAM what to do…"
          value={text}
          maxLength={4000}
          onFocus={() => {
            setTyping(true);
          }}
          onBlur={() => {
            setTyping(false);
          }}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        <button
          type="submit"
          className="primary send"
          disabled={chat.busy || text.trim() === ''}
          aria-label="Send"
        >
          <ArrowUp aria-hidden="true" size={18} />
        </button>
      </form>
    </div>
  );
}

export function Changes({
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
          <Check aria-hidden="true" size={16} />
          Do it
        </button>
      ) : (
        <p className="muted">Your role can look but not make changes.</p>
      )}
    </div>
  );
}

/**
 * The floating helper on every screen: a small mascot button that opens a chat with
 * suggestions for the screen you are on. It grows out of its button and shrinks back into it.
 */
export function HelperBubble({ screen, can }: { screen: string; can: (op: string) => boolean }) {
  const [open, setOpen] = useState(false);
  const reduce = useReducedMotion() === true;
  // A new screen closes the helper, so it never covers the page you moved to.
  useEffect(() => {
    setOpen(false);
  }, [screen]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="helper">
      <AnimatePresence>
        {open ? (
          <motion.section
            key="panel"
            className="helper-panel"
            role="dialog"
            aria-label="SAM helper"
            initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: 0.22, ease: EASE_OUT } }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0.12 } }
                : { opacity: 0, scale: 0.97, y: 6, transition: { duration: 0.15, ease: EASE_OUT } }
            }
          >
            <button
              type="button"
              className="helper-close"
              aria-label="Close SAM helper"
              onClick={() => {
                setOpen(false);
              }}
            >
              <X aria-hidden="true" size={16} />
            </button>
            <ChatPanel
              can={can}
              compact
              label="Message SAM"
              suggestions={suggestionsFor(screen)}
              greeting="How can I help here?"
            />
          </motion.section>
        ) : null}
      </AnimatePresence>
      <button
        type="button"
        className={`helper-button ${open ? 'open' : ''}`}
        aria-label={open ? 'Hide SAM helper' : 'Open SAM helper'}
        aria-expanded={open}
        onClick={() => {
          setOpen((o) => !o);
        }}
      >
        <Mascot size={46} />
      </button>
    </div>
  );
}

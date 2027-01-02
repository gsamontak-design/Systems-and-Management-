import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ArrowUp, Check, Sparkles, X } from 'lucide-react';
import { call, callWithProgress, type PlannedChange } from './api.js';
import type { Definition } from './flow.js';
import { ErrorNote, useAction, useLoad } from './ui.js';
import { Proof } from './proof.js';
import { FlowPreview } from './screens/Automations.js';
import { AiSetup } from './screens/Connections.js';
import { Axolotl, type Mood } from './axolotl.js';
import { ReadAloud, SpeakButton, useReadAloud } from './voice.js';

export interface WorkStep {
  what: string;
  note: string | null;
  ok: boolean;
  ms: number;
}

/** A change that was made, or what came of asking another app. */
interface MadeChange {
  summary: string;
  answer?: string;
  problem?: string;
}

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  changes?: PlannedChange[];
  done?: MadeChange[];
  work?: WorkStep[];
  ms?: number;
  warning?: string;
}

interface Answer {
  reply: string;
  changes: PlannedChange[];
  work: WorkStep[];
  ms: number;
  warning?: string;
}

/** The answer being made: its words so far and what the AI did last. */
interface Live {
  text: string;
  step: WorkStep | null;
}
type Progress = { kind: 'text'; text: string } | { kind: 'work'; step: WorkStep };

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
  const [live, setLive] = useState<Live>({ text: '', step: null });
  const { busy, error, run } = useAction();
  const send = (request: string) => {
    const history = turns.slice(-10).map((t) => ({ role: t.role, content: t.content }));
    setTurns((t) => [...t, { role: 'user', content: request }]);
    setLive({ text: '', step: null });
    void run(async () => {
      const a = await callWithProgress<Answer, Progress>('ask', { request, history }, (p) => {
        setLive((l) => (p.kind === 'text' ? { ...l, text: p.text } : { ...l, step: p.step }));
      });
      const { reply, ...rest } = a;
      setTurns((t) => [...t, { role: 'assistant', content: reply, ...rest }]);
    });
  };
  const markDone = (i: number, done: MadeChange[]) => {
    setTurns((all) => all.map((x, n) => (n === i ? { ...x, done } : x)));
  };
  return { turns, live, busy, error, send, markDone };
}

const seconds = (ms: number) =>
  ms < 100 ? 'under 0.1 seconds' : `${(ms / 1000).toFixed(1)} seconds`;

/** What the AI did to get an answer, step by step, folded away until someone wants to look. */
export function Working({ work, ms }: { work: WorkStep[]; ms: number }) {
  return (
    <details className="ai-working">
      <summary>How the AI got this ({seconds(ms)})</summary>
      <ol>
        {work.map((w, i) => (
          <li key={i}>
            {w.what}
            <span className="muted">
              {w.note === null ? '' : ` · ${w.ok ? '' : 'did not work: '}${w.note}`} ·{' '}
              {seconds(w.ms)}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}

/** When others are first, how many, and about how long that takes. */
function LinePlace() {
  const { data, reload } = useLoad<{ ahead: number | null; seconds: number | null }>('aiLine');
  useEffect(() => {
    const t = setInterval(reload, 3000);
    return () => {
      clearInterval(t);
    };
  }, [reload]);
  if (data?.ahead == null) return null;
  return (
    <p className="muted small" role="status">
      {data.ahead === 1 ? 'One answer comes' : `${String(data.ahead)} answers come`} before yours
      {data.seconds === null ? '' : `, about ${String(Math.max(5, data.seconds))} seconds`}.
    </p>
  );
}

/** The axolotl's mood follows the conversation: thinking while busy, happy once changes are done. */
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
  const here = useLoad<{ speak: boolean; elsewhere: string | null }>(
    can('aiHere') ? 'aiHere' : null,
  );
  const last = chat.turns.at(-1);
  const voice = useReadAloud(last?.role === 'assistant' ? last.content : null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }, [chat.turns.length, chat.busy, chat.live.text, reduce]);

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
        <Axolotl mood={mood} size={132} />
        <div>
          <strong>{greeting ?? 'Hi, I’m Systems and Management AI'}</strong>
          <p className="muted small">
            {chat.busy
              ? 'Thinking…'
              : here.data?.elsewhere == null
                ? 'I run on this computer. I can look anything up; changes wait for you to press Do it. The owner and admins can see what was asked.'
                : 'I run on your other computer. I can look anything up; changes wait for you to press Do it. The owner and admins can see what was asked.'}
          </p>
        </div>
      </div>
      <div className="chat" aria-live="polite" aria-busy={chat.busy}>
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
            {t.warning === undefined ? null : (
              <p className="ai-review" role="note">
                {t.warning}
              </p>
            )}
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
            {t.role === 'assistant' ? <ReadAloud voice={voice} text={t.content} /> : null}
            {t.work === undefined ? null : <Working work={t.work} ms={t.ms ?? 0} />}
          </div>
        ))}
        {chat.busy && chat.live.text !== '' ? (
          <div className="bubble assistant">
            <p>{chat.live.text}</p>
          </div>
        ) : null}
        {chat.busy && chat.live.text === '' ? (
          <div className="bubble assistant typing" aria-label="Thinking">
            <span />
            <span />
            <span />
          </div>
        ) : null}
        {chat.busy && chat.live.text === '' ? <LinePlace /> : null}
        {chat.busy && chat.live.step !== null && chat.live.text === '' ? (
          <p className="muted small">{chat.live.step.what}…</p>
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
      <SpeakButton
        voice={voice}
        speak={here.data?.speak === true}
        disabled={chat.busy}
        onWords={(words) => {
          setText((t) => `${t} ${words}`.trim().slice(0, 4000));
        }}
      />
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
  onApplied: (done: MadeChange[]) => void;
  done: MadeChange[] | undefined;
}) {
  const [picked, setPicked] = useState(() => new Set(changes.map((c) => c.id)));
  const [preview, setPreview] = useState<Definition | null>(null);
  const { busy, error, run } = useAction();
  if (done !== undefined) {
    return (
      <ul className="changes done">
        {done.map((d) => (
          <li key={d.summary}>
            {d.problem === undefined ? `✓ ${d.summary}` : `Not done: ${d.summary}. ${d.problem}`}
            {d.answer === undefined ? null : (
              <blockquote>
                <strong>What the app answered:</strong> {d.answer === '' ? 'nothing' : d.answer}
              </blockquote>
            )}
          </li>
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
            <Proof tool={c.tool} args={c.args} />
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
              const result = await call<MadeChange[]>('applyChanges', { changes: chosen });
              onApplied(result);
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

/** Below this width there is no room beside the page, so the helper floats over it instead. */
const DOCK_QUERY = '(min-width: 1100px)';

/**
 * The helper on every screen: a small axolotl button that opens a chat with suggestions for
 * the screen you are on. On a wide window it docks as a column on the right and the page
 * narrows to make room, so it never covers anything; on a narrow one it floats as a card
 * and closes when you move to another screen.
 */
export function HelperBubble({
  screen,
  can,
  open,
  onOpenChange,
}: {
  screen: string;
  can: (op: string) => boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const reduce = useReducedMotion() === true;
  // On a narrow window a new screen closes the floating helper, so it never covers the page.
  useEffect(() => {
    if (!window.matchMedia(DOCK_QUERY).matches) onOpenChange(false);
    // Only a change of screen closes it (onOpenChange from useState never changes).
  }, [screen, onOpenChange]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onOpenChange(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange]);

  return (
    <>
      <AnimatePresence>
        {open ? (
          <motion.aside
            key="panel"
            className="helper-dock"
            aria-label="SAM helper"
            initial={reduce ? { opacity: 0 } : { opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0, transition: { duration: 0.24, ease: EASE_OUT } }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0.12 } }
                : { opacity: 0, x: 12, transition: { duration: 0.15, ease: EASE_OUT } }
            }
          >
            <div className="helper-panel">
              <button
                type="button"
                className="helper-close"
                aria-label="Close SAM helper"
                onClick={() => {
                  onOpenChange(false);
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
            </div>
          </motion.aside>
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {open ? null : (
          <motion.button
            key="launcher"
            type="button"
            className="helper-button"
            aria-label="Open SAM helper"
            aria-expanded={false}
            initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1, transition: { duration: 0.2, ease: EASE_OUT } }}
            exit={{ opacity: 0, transition: { duration: 0.1 } }}
            onClick={() => {
              onOpenChange(true);
            }}
          >
            <Axolotl size={52} />
          </motion.button>
        )}
      </AnimatePresence>
    </>
  );
}

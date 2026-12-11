import { useEffect, useState, type CSSProperties, type DragEvent } from 'react';
import { call } from '../api.js';
import { Field, useLoad } from '../ui.js';
import {
  parseDesign,
  parseEmail,
  writeEmail,
  type Design,
  type EmailBlock,
  type Look,
} from '../emailBlocks.js';

/**
 * Builds an email like a design tool: drag blocks (heading, text, list, button, picture,
 * line) onto the email, type straight into them, pick colours, or start from a ready
 * design. It reads and writes SAM's plain email format, so sending, tracking and the
 * plain-text copy work the same as for a typed email.
 */
const NEW: Record<EmailBlock['type'], () => EmailBlock> = {
  heading: () => ({ type: 'heading', text: '' }),
  text: () => ({ type: 'text', text: '' }),
  list: () => ({ type: 'list', items: '' }),
  button: () => ({ type: 'button', label: '', url: 'https://' }),
  image: () => ({ type: 'image', src: 'https://', alt: '' }),
  divider: () => ({ type: 'divider' }),
};

const KIND: Record<EmailBlock['type'], string> = {
  heading: 'Heading',
  text: 'Text',
  list: 'Bullet list',
  button: 'Button',
  image: 'Picture',
  divider: 'Divider',
};

const SWATCHES = [
  '#1d1d1f',
  '#ffffff',
  '#f5f5f7',
  '#0a84ff',
  '#4fc3f7',
  '#30d158',
  '#ff9f0a',
  '#ff375f',
];

const FONT_CSS: Record<NonNullable<Design['font']>, string> = {
  sans: 'system-ui, sans-serif',
  serif: 'Georgia, serif',
  rounded: 'ui-rounded, "Trebuchet MS", sans-serif',
};

/** Ready designs to start from; people change every word and colour. */
const DESIGNS: { name: string; body: string }[] = [
  {
    name: 'Welcome',
    body: [
      '%% bg=#f5f5f7 card=#ffffff text=#1d1d1f accent=#0a84ff font=sans',
      '% align=center\n## Welcome, {{firstName | friend}}!',
      'Thanks for joining {{business.name}}. We are glad you are here.',
      '- See what is new\n- Get tips that save you time\n- Hear about offers first',
      '% align=center\n>> [Say hello](https://example.com)',
    ].join('\n\n'),
  },
  {
    name: 'Newsletter',
    body: [
      '%% bg=#ffffff card=#ffffff text=#1d1d1f accent=#1d1d1f font=serif',
      '## This month at {{business.name}}',
      'Hi {{firstName | there}}, here is what happened and what is coming next.',
      '---',
      '### The big news',
      'Write a few lines about your main story.',
      '>> [Read more](https://example.com)',
    ].join('\n\n'),
  },
  {
    name: 'Special offer',
    body: [
      '%% bg=#fff4e5 card=#ffffff text=#1d1d1f accent=#ff375f font=rounded',
      '% align=center color=#ffffff bg=#ff9f0a\n## 20% off this week',
      '% align=center\nHi {{firstName | there}}, a little thank-you from us. The offer ends Sunday.',
      '% align=center\n>> [Shop the offer](https://example.com)',
    ].join('\n\n'),
  },
  {
    name: 'Event invite',
    body: [
      '%% bg=#e8f4ff card=#ffffff text=#1d1d1f accent=#0a84ff font=sans',
      '## You are invited',
      'Join us for an evening with {{business.name}}.',
      '- When: pick a date\n- Where: add the place',
      '>> [Save my seat](https://example.com)',
    ].join('\n\n'),
  },
];

/** Patches where undefined means "take this away". */
type Loose<T> = { [K in keyof T]?: T[K] | undefined };

const startBlocks = (body: string) => {
  const parsed = parseEmail(body);
  return parsed.length === 0 ? [NEW.text()] : parsed;
};

const lookStyle = (look: Look | undefined, design: Design): CSSProperties => ({
  textAlign: look?.align ?? 'left',
  color: look?.color ?? design.text,
  background: look?.bg,
});

function Swatches({
  label,
  value,
  onPick,
  allowNone = false,
}: {
  label: string;
  value: string | undefined;
  onPick: (c: string | undefined) => void;
  allowNone?: boolean;
}) {
  return (
    <div className="swatches" role="group" aria-label={label}>
      <span className="small muted">{label}</span>
      {allowNone ? (
        <button
          type="button"
          className={value === undefined ? 'swatch none on' : 'swatch none'}
          aria-label={`${label}: none`}
          onClick={() => {
            onPick(undefined);
          }}
        />
      ) : null}
      {SWATCHES.map((c) => (
        <button
          key={c}
          type="button"
          className={value === c ? 'swatch on' : 'swatch'}
          style={{ background: c }}
          aria-label={`${label}: ${c}`}
          onClick={() => {
            onPick(c);
          }}
        />
      ))}
      <input
        type="color"
        aria-label={`${label}: any colour`}
        value={value ?? '#000000'}
        onChange={(e) => {
          onPick(e.target.value);
        }}
      />
    </div>
  );
}

export function EmailDesigner({
  body,
  onChange,
}: {
  body: string;
  onChange: (body: string) => void;
}) {
  const [blocks, setBlocks] = useState<EmailBlock[]>(() => startBlocks(body));
  const [design, setDesign] = useState<Design>(() => parseDesign(body));
  const [asText, setAsText] = useState(false);
  const [focus, setFocus] = useState(0);
  const [dragging, setDragging] = useState<number | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const fields = useLoad<string[]>('templateFields');
  const [html, setHtml] = useState('');

  const update = (next: EmailBlock[], nextDesign = design) => {
    setBlocks(next);
    setDesign(nextDesign);
    onChange(writeEmail(next, nextDesign));
  };
  const set = (i: number, patch: Partial<EmailBlock>) => {
    update(blocks.map((b, k) => (k === i ? ({ ...b, ...patch } as EmailBlock) : b)));
  };
  const setLook = (i: number, patch: Loose<Look>) => {
    const b = blocks[i];
    if (b === undefined) return;
    const look = Object.fromEntries(
      Object.entries({ ...b.look, ...patch }).filter(([, v]) => v !== undefined),
    ) as Look;
    const { look: _old, ...rest } = b;
    update(
      blocks.map((x, k) =>
        k !== i ? x : Object.keys(look).length === 0 ? (rest as EmailBlock) : { ...b, look },
      ),
    );
  };
  const setDesignKey = (patch: Loose<Design>) => {
    update(
      blocks,
      Object.fromEntries(
        Object.entries({ ...design, ...patch }).filter(([, v]) => v !== undefined),
      ),
    );
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= blocks.length || from === to) return;
    const next = [...blocks];
    const [b] = next.splice(from, 1);
    if (b === undefined) return;
    next.splice(to, 0, b);
    update(next);
    // The block being moved keeps its place as the one personal fields go into.
    setFocus(to);
  };
  const add = (type: EmailBlock['type'], at = blocks.length) => {
    update([...blocks.slice(0, at), NEW[type](), ...blocks.slice(at)]);
    setFocus(at);
  };
  const dropAt = (e: DragEvent, at: number) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('application/sam-block') as EmailBlock['type'];
    if (type in NEW) add(type, at);
    else if (dragging !== null) move(dragging, Math.min(at, blocks.length - 1));
    setDragging(null);
  };
  const applyDesign = (name: string) => {
    const d = DESIGNS.find((x) => x.name === name);
    if (d === undefined) return;
    setOffer(null);
    setFocus(0);
    update(startBlocks(d.body), parseDesign(d.body));
  };
  const insertField = (field: string) => {
    const b = blocks[focus];
    const tag = `{{${field}}}`;
    if (b?.type === 'text' || b?.type === 'heading') set(focus, { text: `${b.text}${tag}` });
    else if (b?.type === 'list') set(focus, { items: `${b.items}${tag}` });
    else update([...blocks, { type: 'text', text: tag }]);
  };

  const source = writeEmail(blocks, design);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      void call<{ html: string }>('renderEmail', { body: source })
        .then((r) => {
          if (live) setHtml(r.html);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [source]);

  const focused = blocks[focus];
  return (
    <div className="wide email-designer">
      <div className="row spread">
        <strong>Message</strong>
        <span className="row">
          <select
            aria-label="Start from a design"
            value=""
            onChange={(e) => {
              const name = e.target.value;
              if (name === '') return;
              if (writeEmail(blocks) === '') applyDesign(name);
              else setOffer(name);
            }}
          >
            <option value="">Start from a design…</option>
            {DESIGNS.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
              </option>
            ))}
          </select>
          <label className="check">
            <input
              type="checkbox"
              checked={asText}
              onChange={(e) => {
                if (!e.target.checked) {
                  setBlocks(startBlocks(source));
                  setDesign(parseDesign(source));
                }
                setAsText(e.target.checked);
              }}
            />
            Edit as plain text
          </label>
        </span>
      </div>
      {offer === null ? null : (
        <div className="row notice" role="alert">
          Replace your message with the “{offer}” design?
          <button
            type="button"
            className="small primary"
            onClick={() => {
              applyDesign(offer);
            }}
          >
            Replace
          </button>
          <button
            type="button"
            className="small"
            onClick={() => {
              setOffer(null);
            }}
          >
            Keep mine
          </button>
        </div>
      )}
      <div className={asText ? 'designer-grid' : 'designer-grid three'}>
        {asText ? null : (
          <div className="designer-tools">
            <p className="small muted">Drag onto your email, or click to add</p>
            <div className="palette">
              {(Object.keys(NEW) as EmailBlock['type'][]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className="small tile"
                  draggable
                  onDragStart={(e: DragEvent) => {
                    e.dataTransfer.effectAllowed = 'copy';
                    e.dataTransfer.setData('application/sam-block', t);
                  }}
                  onClick={() => {
                    add(t);
                  }}
                >
                  + {KIND[t]}
                </button>
              ))}
            </div>
            {fields.data === null ? null : (
              <select
                aria-label="Insert a personal field"
                value=""
                onChange={(e) => {
                  if (e.target.value !== '') insertField(e.target.value);
                }}
              >
                <option value="">Insert a personal field…</option>
                {fields.data.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            )}
            {focused === undefined || focused.type === 'divider' ? null : (
              <div className="look-bar">
                <strong className="small">Block {focus + 1}</strong>
                <div className="row" role="group" aria-label="Line up">
                  {(['left', 'center', 'right'] as const).map((a) => (
                    <button
                      key={a}
                      type="button"
                      className={(focused.look?.align ?? 'left') === a ? 'small primary' : 'small'}
                      aria-label={`Line up ${a}`}
                      onClick={() => {
                        setLook(focus, { align: a === 'left' ? undefined : a });
                      }}
                    >
                      {a === 'left' ? '⇤' : a === 'center' ? '↔' : '⇥'}
                    </button>
                  ))}
                </div>
                <Swatches
                  label={focused.type === 'button' ? 'Button text colour' : 'Text colour'}
                  value={focused.look?.color}
                  allowNone
                  onPick={(color) => {
                    setLook(focus, { color });
                  }}
                />
                <Swatches
                  label={focused.type === 'button' ? 'Button colour' : 'Background'}
                  value={focused.look?.bg}
                  allowNone
                  onPick={(bg) => {
                    setLook(focus, { bg });
                  }}
                />
              </div>
            )}
            <div className="look-bar">
              <strong className="small">Whole email</strong>
              <Swatches
                label="Page colour"
                value={design.bg}
                allowNone
                onPick={(bg) => {
                  setDesignKey({ bg });
                }}
              />
              <Swatches
                label="Buttons"
                value={design.accent}
                allowNone
                onPick={(accent) => {
                  setDesignKey({ accent });
                }}
              />
              <Swatches
                label="Words"
                value={design.text}
                allowNone
                onPick={(text) => {
                  setDesignKey({ text });
                }}
              />
              <select
                aria-label="Font"
                value={design.font ?? ''}
                onChange={(e) => {
                  setDesignKey({
                    font: e.target.value === '' ? undefined : (e.target.value as Design['font']),
                  });
                }}
              >
                <option value="">Font: plain</option>
                <option value="sans">Font: clean</option>
                <option value="serif">Font: classic</option>
                <option value="rounded">Font: friendly</option>
              </select>
            </div>
          </div>
        )}
        <div>
          {asText ? (
            <textarea
              aria-label="Message text"
              rows={14}
              value={source}
              onChange={(e) => {
                setBlocks(parseEmail(e.target.value));
                setDesign(parseDesign(e.target.value));
                onChange(e.target.value);
              }}
            />
          ) : (
            <ol
              className="blocks canvas-email"
              style={{
                background: design.bg,
                ...(design.card === undefined ? {} : { '--card': design.card }),
                fontFamily: design.font === undefined ? undefined : FONT_CSS[design.font],
              }}
              onDragOver={(e: DragEvent) => {
                e.preventDefault();
              }}
              onDrop={(e: DragEvent) => {
                dropAt(e, blocks.length);
              }}
            >
              {blocks.map((b, i) => {
                const n = String(i + 1);
                const style = lookStyle(b.look, design);
                return (
                  <li
                    key={i}
                    className={[
                      'block',
                      dragging === i ? 'dragging' : '',
                      focus === i ? 'picked' : '',
                    ].join(' ')}
                    draggable
                    onDragStart={(e: DragEvent) => {
                      e.dataTransfer.effectAllowed = 'move';
                      setDragging(i);
                    }}
                    onDragOver={(e: DragEvent) => {
                      e.preventDefault();
                    }}
                    onDrop={(e: DragEvent) => {
                      e.stopPropagation();
                      dropAt(e, i);
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                    }}
                    onFocus={() => {
                      setFocus(i);
                    }}
                    onClick={(e) => {
                      // Buttons inside (like Move up) pick their own block.
                      if (e.target === e.currentTarget) setFocus(i);
                    }}
                  >
                    <div className="row spread">
                      <span className="block-kind" title="Drag to move">
                        ⠿ {KIND[b.type]}
                      </span>
                      <span className="row">
                        <button
                          type="button"
                          className="small"
                          aria-label={`Move block ${n} up`}
                          disabled={i === 0}
                          onClick={() => {
                            move(i, i - 1);
                          }}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="small"
                          aria-label={`Move block ${n} down`}
                          disabled={i === blocks.length - 1}
                          onClick={() => {
                            move(i, i + 1);
                          }}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="small"
                          aria-label={`Remove block ${n}`}
                          onClick={() => {
                            update(blocks.filter((_, k) => k !== i));
                          }}
                        >
                          ✕
                        </button>
                      </span>
                    </div>
                    {b.type === 'heading' ? (
                      <input
                        aria-label={`Block ${n} heading`}
                        className="as-heading"
                        placeholder="Type a heading"
                        style={style}
                        value={b.text}
                        onChange={(e) => {
                          set(i, { text: e.target.value });
                        }}
                      />
                    ) : b.type === 'text' ? (
                      <textarea
                        aria-label={`Block ${n} text`}
                        rows={4}
                        placeholder="Type your message"
                        style={style}
                        value={b.text}
                        onChange={(e) => {
                          set(i, { text: e.target.value });
                        }}
                      />
                    ) : b.type === 'list' ? (
                      <textarea
                        aria-label={`Block ${n} list, one item per line`}
                        rows={3}
                        placeholder="One item per line"
                        style={style}
                        value={b.items}
                        onChange={(e) => {
                          set(i, { items: e.target.value });
                        }}
                      />
                    ) : b.type === 'button' ? (
                      <div className="row" style={{ justifyContent: style.textAlign }}>
                        <input
                          aria-label={`Block ${n} button label`}
                          placeholder="Book now"
                          className="as-button"
                          style={{
                            background: b.look?.bg ?? design.accent ?? '#1f6f5c',
                            color: b.look?.color ?? '#ffffff',
                          }}
                          value={b.label}
                          onChange={(e) => {
                            set(i, { label: e.target.value });
                          }}
                        />
                        <input
                          aria-label={`Block ${n} button link`}
                          type="url"
                          value={b.url}
                          onChange={(e) => {
                            set(i, { url: e.target.value });
                          }}
                        />
                      </div>
                    ) : b.type === 'image' ? (
                      <div style={style}>
                        {/^https?:\/\/\S+\.\S+/.test(b.src) ? (
                          <img className="block-image" src={b.src} alt={b.alt} />
                        ) : null}
                        <div className="row">
                          <input
                            aria-label={`Block ${n} picture link`}
                            type="url"
                            placeholder="https://…/picture.jpg"
                            value={b.src}
                            onChange={(e) => {
                              set(i, { src: e.target.value });
                            }}
                          />
                          <input
                            aria-label={`Block ${n} picture description`}
                            placeholder="What it shows"
                            value={b.alt}
                            onChange={(e) => {
                              set(i, { alt: e.target.value });
                            }}
                          />
                        </div>
                      </div>
                    ) : (
                      <hr />
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          {asText ? (
            <p className="muted">
              ## Heading · - list item · **bold** · [link](https://…) · {'>> [Button](https://…)'} ·
              {' ![picture](https://…)'} · --- for a line
            </p>
          ) : null}
        </div>
        <Field label="Preview">
          <EmailFrame html={html} />
        </Field>
      </div>
    </div>
  );
}

function EmailFrame({ html }: { html: string }) {
  return (
    <iframe
      title="Email preview"
      className="email-preview"
      sandbox=""
      srcDoc={`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui,sans-serif;max-width:560px;margin:16px auto;padding:0 12px;color:#222;line-height:1.5">${html}</body>`}
    />
  );
}

/** How a saved email looks, with its buttons and headings. */
export function EmailView({ body }: { body: string }) {
  const r = useLoad<{ html: string }>('renderEmail', { body });
  return <EmailFrame html={r.data?.html ?? ''} />;
}

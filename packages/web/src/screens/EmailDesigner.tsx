import { useEffect, useState, type DragEvent } from 'react';
import { call } from '../api.js';
import { Field, useLoad } from '../ui.js';
import { parseEmail, writeEmail, type EmailBlock } from '../emailBlocks.js';

/**
 * Builds an email from blocks (heading, text, list, button, divider) that people can drag
 * into order. It reads and writes SAM's plain email format, so sending, tracking and the
 * plain-text copy work the same as for a typed email.
 */
const NEW: Record<EmailBlock['type'], () => EmailBlock> = {
  heading: () => ({ type: 'heading', text: '' }),
  text: () => ({ type: 'text', text: '' }),
  list: () => ({ type: 'list', items: '' }),
  button: () => ({ type: 'button', label: '', url: 'https://' }),
  divider: () => ({ type: 'divider' }),
};

const KIND: Record<EmailBlock['type'], string> = {
  heading: 'Heading',
  text: 'Text',
  list: 'Bullet list',
  button: 'Button',
  divider: 'Divider',
};

export function EmailDesigner({
  body,
  onChange,
}: {
  body: string;
  onChange: (body: string) => void;
}) {
  const [blocks, setBlocks] = useState<EmailBlock[]>(() => {
    const parsed = parseEmail(body);
    return parsed.length === 0 ? [NEW.text()] : parsed;
  });
  const [asText, setAsText] = useState(false);
  const [focus, setFocus] = useState(0);
  const [dragging, setDragging] = useState<number | null>(null);
  const fields = useLoad<string[]>('templateFields');
  const [html, setHtml] = useState('');

  const update = (next: EmailBlock[]) => {
    setBlocks(next);
    onChange(writeEmail(next));
  };
  const set = (i: number, patch: Partial<EmailBlock>) => {
    update(blocks.map((b, k) => (k === i ? ({ ...b, ...patch } as EmailBlock) : b)));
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
  const insertField = (field: string) => {
    const b = blocks[focus];
    const tag = `{{${field}}}`;
    if (b?.type === 'text' || b?.type === 'heading') set(focus, { text: `${b.text}${tag}` });
    else if (b?.type === 'list') set(focus, { items: `${b.items}${tag}` });
    else update([...blocks, { type: 'text', text: tag }]);
  };

  const source = writeEmail(blocks);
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

  return (
    <div className="wide email-designer">
      <div className="row spread">
        <strong>Message</strong>
        <label className="check">
          <input
            type="checkbox"
            checked={asText}
            onChange={(e) => {
              if (!e.target.checked) {
                const parsed = parseEmail(source);
                setBlocks(parsed.length === 0 ? [NEW.text()] : parsed);
              }
              setAsText(e.target.checked);
            }}
          />
          Edit as plain text
        </label>
      </div>
      <div className="designer-grid">
        <div>
          {asText ? (
            <textarea
              aria-label="Message text"
              rows={14}
              value={source}
              onChange={(e) => {
                const parsed = parseEmail(e.target.value);
                setBlocks(parsed);
                onChange(e.target.value);
              }}
            />
          ) : (
            <ol className="blocks">
              {blocks.map((b, i) => {
                const n = String(i + 1);
                return (
                  <li
                    key={i}
                    className={dragging === i ? 'block dragging' : 'block'}
                    draggable
                    onDragStart={(e: DragEvent) => {
                      e.dataTransfer.effectAllowed = 'move';
                      setDragging(i);
                    }}
                    onDragOver={(e: DragEvent) => {
                      e.preventDefault();
                    }}
                    onDrop={(e: DragEvent) => {
                      e.preventDefault();
                      if (dragging !== null) move(dragging, i);
                      setDragging(null);
                    }}
                    onDragEnd={() => {
                      setDragging(null);
                    }}
                    onFocus={() => {
                      setFocus(i);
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
                        value={b.text}
                        onChange={(e) => {
                          set(i, { text: e.target.value });
                        }}
                      />
                    ) : b.type === 'text' ? (
                      <textarea
                        aria-label={`Block ${n} text`}
                        rows={4}
                        value={b.text}
                        onChange={(e) => {
                          set(i, { text: e.target.value });
                        }}
                      />
                    ) : b.type === 'list' ? (
                      <textarea
                        aria-label={`Block ${n} list, one item per line`}
                        rows={3}
                        value={b.items}
                        onChange={(e) => {
                          set(i, { items: e.target.value });
                        }}
                      />
                    ) : b.type === 'button' ? (
                      <div className="row">
                        <input
                          aria-label={`Block ${n} button label`}
                          placeholder="Book now"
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
              --- for a line
            </p>
          ) : (
            <div className="row">
              {(Object.keys(NEW) as EmailBlock['type'][]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className="small"
                  onClick={() => {
                    update([...blocks, NEW[t]()]);
                    setFocus(blocks.length);
                  }}
                >
                  + {KIND[t]}
                </button>
              ))}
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
            </div>
          )}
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

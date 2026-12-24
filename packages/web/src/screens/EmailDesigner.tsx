import { useEffect, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import { call } from '../api.js';
import { Badge, useLoad } from '../ui.js';
import { DesignImport } from './DesignImport.js';
import { PictureMaker } from './PictureMaker.js';
import { base64 } from './RecordCards.js';
import {
  emptyCard,
  parseDesign,
  parseEmail,
  writeEmail,
  type Design,
  type Card,
  type EmailBlock,
  type Look,
  type When,
} from '../emailBlocks.js';
import {
  ButtonLink,
  SavedChoice,
  SaveForOthers,
  SuggestedInput,
  type SavedBlock,
} from './EmailBlockInputs.js';

type BrandKit = Design & { logo?: string };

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
  spacer: () => ({ type: 'spacer', size: 32 }),
  columns: () => ({ type: 'columns', cards: [emptyCard(), emptyCard()] }),
  product: () => ({ type: 'product', card: { ...emptyCard(), label: 'Buy now' } }),
  social: () => ({
    type: 'social',
    links: [
      { label: 'Instagram', url: 'https://' },
      { label: 'Facebook', url: 'https://' },
    ],
  }),
  video: () => ({ type: 'video', label: 'Watch the video', url: 'https://' }),
  countdown: () => ({
    type: 'countdown',
    date: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
    words: 'until the offer ends',
  }),
  saved: () => ({ type: 'saved', id: '' }),
  suggested: () => ({ type: 'suggested', count: 3, label: '', url: '' }),
};

const KIND: Record<EmailBlock['type'], string> = {
  heading: 'Heading',
  text: 'Text',
  list: 'Bullet list',
  button: 'Button',
  image: 'Picture',
  divider: 'Divider',
  spacer: 'Space',
  columns: 'Columns',
  product: 'Product',
  social: 'Social links',
  video: 'Video',
  countdown: 'Countdown',
  saved: 'Saved block',
  suggested: 'Suggested products',
};

const SOCIAL = [
  'Instagram',
  'Facebook',
  'LinkedIn',
  'TikTok',
  'YouTube',
  'X',
  'Pinterest',
  'WhatsApp',
  'Website',
];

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
  modern: '"Helvetica Neue", Helvetica, Arial, sans-serif',
  elegant: 'Palatino, "Palatino Linotype", Georgia, serif',
};

/** A picture the email shows: an added one (`sam:<id>`) is fetched from SAM. */
function Pic({ src, alt }: { src: string; alt: string }) {
  const added = src.startsWith('sam:');
  const r = useLoad<{ url: string }>(added ? 'emailPicture' : null, { id: src.slice(4) });
  const url = added ? r.data?.url : /^https?:\/\/\S+\.\S+/.test(src) ? src : undefined;
  return url === undefined || url === '' ? null : (
    <img className="block-image" src={url} alt={alt} />
  );
}

/** Makes a big photo small enough for email (1200 px wide at most); GIFs stay as they are. */
export async function shrink(file: File): Promise<{ name: string; data: string }> {
  if (file.type === 'image/gif' || file.size < 300 * 1024) {
    return { name: file.name, data: await base64(file) };
  }
  const img = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / img.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((done) => {
    canvas.toBlob(done, 'image/jpeg', 0.85);
  });
  if (blob === null) throw new Error('That picture could not be read');
  return { name: file.name.replace(/\.\w+$/, '') + '.jpg', data: await base64(blob) };
}

/** A picture link, or a picture from this computer, with what it shows. */
function PictureInput({
  label,
  src,
  alt,
  onChange,
}: {
  label: string;
  src: string;
  alt: string;
  onChange: (patch: { src?: string; alt?: string }) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  return (
    <div className="pic-input">
      <Pic src={src} alt={alt} />
      <div className="row">
        <label className="button small">
          Upload a picture
          <input
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            aria-label={`${label} upload`}
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file === undefined) return;
              setError(null);
              void shrink(file)
                .then((f) => call<{ id: string }>('addEmailPicture', f))
                .then((p) => {
                  onChange({ src: `sam:${p.id}`, alt: alt === '' ? file.name : alt });
                })
                .catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : 'The picture was not added');
                });
            }}
          />
        </label>
        <button
          type="button"
          className="small"
          aria-label={`${making ? 'Never mind' : 'Make a picture'}: ${label}`}
          onClick={() => {
            setMaking(!making);
          }}
        >
          {making ? 'Never mind' : 'Make a picture'}
        </button>
        <input
          aria-label={`${label} link`}
          type="url"
          placeholder="or https://…/picture.jpg"
          value={src.startsWith('sam:') ? '' : src}
          onChange={(e) => {
            onChange({ src: e.target.value });
          }}
        />
        <input
          aria-label={`${label} description`}
          placeholder="What it shows"
          value={alt}
          onChange={(e) => {
            onChange({ alt: e.target.value });
          }}
        />
      </div>
      {error === null ? null : (
        <p className="small error" role="alert">
          {error}
        </p>
      )}
      {making ? (
        <PictureMaker
          ideas
          onUse={async ({ alt: said, ...picture }) => {
            const { id } = await call<{ id: string }>('addEmailPicture', picture);
            onChange({ src: `sam:${id}`, alt: alt === '' ? said : alt });
            setMaking(false);
          }}
        />
      ) : null}
    </div>
  );
}

/** A product box or one column: picture, title, price, words and a button. */
function CardEditor({
  label,
  card,
  price,
  onChange,
}: {
  label: string;
  card: Card;
  price: boolean;
  onChange: (c: Card) => void;
}) {
  const set = (patch: Partial<Card>) => {
    onChange({ ...card, ...patch });
  };
  return (
    <div className="card-editor">
      <PictureInput label={`${label} picture`} src={card.src} alt={card.alt} onChange={set} />
      <input
        aria-label={`${label} title`}
        className="as-heading small-heading"
        placeholder="Title"
        value={card.title}
        onChange={(e) => {
          set({ title: e.target.value });
        }}
      />
      {price ? (
        <input
          aria-label={`${label} price`}
          placeholder="£20.00"
          value={card.price}
          onChange={(e) => {
            set({ price: e.target.value });
          }}
        />
      ) : null}
      <textarea
        aria-label={`${label} words`}
        rows={2}
        placeholder="A few words"
        value={card.text}
        onChange={(e) => {
          set({ text: e.target.value });
        }}
      />
      <div className="row">
        <input
          aria-label={`${label} button label`}
          placeholder="Button (optional)"
          value={card.label}
          onChange={(e) => {
            set({ label: e.target.value });
          }}
        />
        <input
          aria-label={`${label} button link`}
          type="url"
          placeholder="https://…"
          value={card.url}
          onChange={(e) => {
            set({ url: e.target.value });
          }}
        />
      </div>
    </div>
  );
}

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
  isNew = false,
  part = false,
}: {
  body: string;
  onChange: (body: string) => void;
  /** For one saved block: without what belongs to a whole email. */
  part?: boolean;
  /** A new email starts in the business's brand. */
  isNew?: boolean;
}) {
  const [blocks, setBlocks] = useState<EmailBlock[]>(() => startBlocks(body));
  const [design, setDesign] = useState<Design>(() => parseDesign(body));
  const [asText, setAsText] = useState(false);
  const [focus, setFocus] = useState(0);
  const [dragging, setDragging] = useState<number | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const fields = useLoad<string[]>('templateFields');
  const saved = useLoad<{ id: string; name: string; body: string }[]>('templates');
  const brand = useLoad<BrandKit>('brandKit');
  const lists = useLoad<{ id: string; name: string }[]>(part ? null : 'segments');
  const savedBlocks = useLoad<SavedBlock[]>(part ? null : 'savedBlocks');
  const [html, setHtml] = useState('');
  const source = writeEmail(blocks, design);
  const [fallback, setFallback] = useState('');
  const [sel, setSel] = useState<{ i: number; start: number; end: number } | null>(null);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [phone, setPhone] = useState(false);
  const [dark, setDark] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [testTo, setTestTo] = useState('');
  /** The logo picked here before it is saved with the brand ('' takes it away). */
  const [logo, setLogo] = useState<string | null>(null);
  const brandLogo = logo ?? brand.data?.logo ?? '';
  const me = useLoad<{ user: { email: string } }>('me');
  // Undo and redo keep whole versions; typing in one go counts as one change.
  const past = useRef<string[]>([]);
  const future = useRef<string[]>([]);
  const lastPush = useRef(0);

  const show = (src: string) => {
    setBlocks(startBlocks(src));
    setDesign(parseDesign(src));
    onChange(src);
  };
  const update = (next: EmailBlock[], nextDesign = design, typing = false) => {
    const now = Date.now();
    if (!typing || now - lastPush.current > 800)
      past.current = [...past.current.slice(-49), source];
    lastPush.current = now;
    future.current = [];
    setBlocks(next);
    setDesign(nextDesign);
    onChange(writeEmail(next, nextDesign));
  };
  const undo = () => {
    const prev = past.current.pop();
    if (prev === undefined) return;
    future.current.push(source);
    lastPush.current = 0;
    show(prev);
  };
  const redo = () => {
    const next = future.current.pop();
    if (next === undefined) return;
    past.current.push(source);
    lastPush.current = 0;
    show(next);
  };
  const set = (i: number, patch: Partial<EmailBlock>) => {
    update(
      blocks.map((b, k) => (k === i ? ({ ...b, ...patch } as EmailBlock) : b)),
      design,
      true,
    );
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
  const setWhen = (i: number, when: When | undefined) => {
    update(
      blocks.map((x, k) => {
        if (k !== i) return x;
        const { when: _old, ...rest } = x;
        return when === undefined ? rest : { ...rest, when };
      }),
    );
  };
  const listName = (id: string) => lists.data?.find((l) => l.id === id)?.name;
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
  const designs = [
    ...DESIGNS,
    ...(saved.data ?? []).map((t) => ({ name: `Saved: ${t.name}`, body: t.body })),
  ];
  const applyDesign = (name: string) => {
    const d = designs.find((x) => x.name === name);
    if (d === undefined) return;
    setOffer(null);
    setFocus(0);
    update(startBlocks(d.body), parseDesign(d.body));
  };
  const useBrand = () => {
    const { logo, ...colours } = brand.data ?? {};
    const hasLogo = logo === undefined || blocks.some((b) => b.type === 'image' && b.src === logo);
    update(
      hasLogo
        ? blocks
        : [{ type: 'image', src: logo, alt: 'Logo', look: { align: 'center' } }, ...blocks],
      { ...design, ...colours },
    );
  };
  // A new email starts in the business's brand.
  const branded = useRef(false);
  useEffect(() => {
    if (branded.current || brand.data === null) return;
    branded.current = true;
    if (isNew && Object.keys(brand.data).length > 0) useBrand();
  });
  /** Wraps the words picked in the focused block, or adds `fallbackText` at its end. */
  const wrap = (before: string, after: string, fallbackText: string) => {
    const b = blocks[focus];
    if (b === undefined || (b.type !== 'text' && b.type !== 'heading' && b.type !== 'list')) return;
    const value = b.type === 'list' ? b.items : b.text;
    const range = sel?.i === focus && sel.end > sel.start ? sel : null;
    const next =
      range === null
        ? `${value}${value === '' || value.endsWith(' ') ? '' : ' '}${before}${fallbackText}${after}`
        : value.slice(0, range.start) +
          before +
          value.slice(range.start, range.end) +
          after +
          value.slice(range.end);
    set(focus, b.type === 'list' ? { items: next } : { text: next });
  };
  const insertField = (field: string) => {
    const b = blocks[focus];
    const tag = `{{${field}${fallback.trim() === '' ? '' : ` | ${fallback.replace(/[{}]/g, '').trim()}`}}}`;
    if (b?.type === 'text' || b?.type === 'heading') set(focus, { text: `${b.text}${tag}` });
    else if (b?.type === 'list') set(focus, { items: `${b.items}${tag}` });
    else update([...blocks, { type: 'text', text: tag }]);
  };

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
    <div
      className="wide email-designer"
      onKeyDown={(e) => {
        // Text boxes keep their own undo; elsewhere Cmd/Ctrl+Z undoes design changes.
        if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      }}
    >
      <div className="row spread">
        <strong>Message</strong>
        <span className="row">
          <button
            type="button"
            className="small"
            disabled={past.current.length === 0}
            onClick={undo}
          >
            ↶ Undo
          </button>
          <button
            type="button"
            className="small"
            disabled={future.current.length === 0}
            onClick={redo}
          >
            ↷ Redo
          </button>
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
            {designs.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
              </option>
            ))}
          </select>
          {part ? null : (
            <DesignImport
              empty={writeEmail(blocks) === ''}
              shrink={shrink}
              use={(b) => {
                setFocus(0);
                update(startBlocks(b));
              }}
            />
          )}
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
              {(Object.keys(NEW) as EmailBlock['type'][])
                .filter((t) => !part || t !== 'saved')
                .map((t) => (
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
              <input
                aria-label="If the field is empty, show"
                placeholder="If empty, show… (e.g. there)"
                value={fallback}
                onChange={(e) => {
                  setFallback(e.target.value);
                }}
              />
            )}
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
            {focused === undefined ||
            focused.type === 'divider' ||
            focused.type === 'saved' ||
            focused.type === 'spacer' ? null : (
              <div className="look-bar">
                <strong className="small">Block {focus + 1}</strong>
                {focused.type === 'text' ||
                focused.type === 'heading' ||
                focused.type === 'list' ? (
                  <div className="row" role="group" aria-label="Words">
                    <button
                      type="button"
                      className="small"
                      aria-label="Bold"
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onClick={() => {
                        wrap('**', '**', 'bold words');
                      }}
                    >
                      <b>B</b>
                    </button>
                    <button
                      type="button"
                      className="small"
                      onMouseDown={(e) => {
                        e.preventDefault();
                      }}
                      onClick={() => {
                        setLinkUrl(linkUrl === null ? 'https://' : null);
                      }}
                    >
                      Link
                    </button>
                    {linkUrl === null ? null : (
                      <>
                        <input
                          aria-label="Link goes to"
                          type="url"
                          value={linkUrl}
                          onChange={(e) => {
                            setLinkUrl(e.target.value);
                          }}
                        />
                        <button
                          type="button"
                          className="small primary"
                          disabled={!/^https?:\/\/\S+\.\S+$/.test(linkUrl)}
                          onClick={() => {
                            wrap('[', `](${linkUrl})`, 'link words');
                            setLinkUrl(null);
                          }}
                        >
                          Add link
                        </button>
                      </>
                    )}
                  </div>
                ) : null}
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
            {part || focused === undefined || focused.type === 'saved' ? null : (
              <SaveForOthers
                key={focus}
                number={focus + 1}
                body={writeEmail([focused]).replace(/^%\? .*\n/, '')}
                onSaved={(id) => {
                  const { when } = focused;
                  const next: EmailBlock = { type: 'saved', id, ...(when && { when }) };
                  update(blocks.map((b, k) => (k === focus ? next : b)));
                  savedBlocks.reload();
                }}
              />
            )}
            {focused === undefined ||
            (focused.when === undefined && (lists.data ?? []).length === 0) ? null : (
              <div className="look-bar">
                <label className="small">
                  Who sees block {focus + 1}
                  <select
                    value={
                      focused.when === undefined
                        ? ''
                        : `${focused.when.on ? 'on' : 'not'}=${focused.when.list}`
                    }
                    onChange={(e) => {
                      const [how, list] = e.target.value.split('=');
                      setWhen(focus, list === undefined ? undefined : { list, on: how === 'on' });
                    }}
                  >
                    <option value="">Everyone</option>
                    {focused.when !== undefined &&
                    lists.data !== null &&
                    listName(focused.when.list) === undefined ? (
                      <option value={`${focused.when.on ? 'on' : 'not'}=${focused.when.list}`}>
                        Nobody: its list was deleted
                      </option>
                    ) : null}
                    {(['on', 'not'] as const).map((how) => (
                      <optgroup
                        key={how}
                        label={how === 'on' ? 'Only people on' : 'Only people not on'}
                      >
                        {(lists.data ?? []).map((l) => (
                          <option key={l.id} value={`${how}=${l.id}`}>
                            {how === 'on' ? 'On' : 'Not on'} “{l.name}”
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              </div>
            )}
            {part ? null : (
              <>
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
                        font:
                          e.target.value === '' ? undefined : (e.target.value as Design['font']),
                      });
                    }}
                  >
                    <option value="">Font: plain</option>
                    <option value="sans">Font: clean</option>
                    <option value="serif">Font: classic</option>
                    <option value="rounded">Font: friendly</option>
                    <option value="modern">Font: modern</option>
                    <option value="elegant">Font: elegant</option>
                  </select>
                </div>
                <div className="look-bar">
                  <strong className="small">My brand</strong>
                  <PictureInput
                    label="Logo"
                    src={brandLogo}
                    alt="Logo"
                    onChange={(p) => {
                      if (p.src !== undefined) setLogo(p.src);
                    }}
                  />
                  <div className="row">
                    <button
                      type="button"
                      className="small"
                      onClick={() => {
                        const brandKit = {
                          ...design,
                          ...(/^(sam:|https:\/\/)\S+/.test(brandLogo) ? { logo: brandLogo } : {}),
                        };
                        void call<BrandKit>('saveBrandKit', { brand: brandKit })
                          .then(() => {
                            brand.reload();
                            setNote('Saved as your brand. New emails start with it.');
                          })
                          .catch((err: unknown) => {
                            setNote(err instanceof Error ? err.message : 'Not saved');
                          });
                      }}
                    >
                      Save as my brand
                    </button>
                    <button
                      type="button"
                      className="small"
                      disabled={brand.data === null || Object.keys(brand.data).length === 0}
                      onClick={useBrand}
                    >
                      Use my brand
                    </button>
                  </div>
                </div>
              </>
            )}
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
                      {b.when === undefined || lists.data === null ? null : (
                        <Badge tone="warn">
                          {listName(b.when.list) === undefined
                            ? 'nobody: list deleted'
                            : `${b.when.on ? 'only' : 'not'} ${listName(b.when.list) ?? ''}`}
                        </Badge>
                      )}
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
                          aria-label={`Copy block ${n}`}
                          onClick={() => {
                            update([
                              ...blocks.slice(0, i + 1),
                              structuredClone(b),
                              ...blocks.slice(i + 1),
                            ]);
                            setFocus(i + 1);
                          }}
                        >
                          ⧉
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
                        onSelect={(e) => {
                          const t = e.currentTarget;
                          setSel({ i, start: t.selectionStart ?? 0, end: t.selectionEnd ?? 0 });
                        }}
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
                        onSelect={(e) => {
                          const t = e.currentTarget;
                          setSel({ i, start: t.selectionStart, end: t.selectionEnd });
                        }}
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
                        onSelect={(e) => {
                          const t = e.currentTarget;
                          setSel({ i, start: t.selectionStart, end: t.selectionEnd });
                        }}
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
                        <ButtonLink
                          label={`Block ${n} button link`}
                          url={b.url}
                          onChange={(url) => {
                            set(i, { url });
                          }}
                        />
                      </div>
                    ) : b.type === 'image' ? (
                      <div style={style}>
                        <PictureInput
                          label={`Block ${n} picture`}
                          src={b.src}
                          alt={b.alt}
                          onChange={(p) => {
                            set(i, p);
                          }}
                        />
                        {b.src.startsWith('sam:') && b.alt.trim() === '' ? (
                          <p className="small muted">
                            Say above what the picture shows, for people who cannot see it.
                          </p>
                        ) : null}
                        <label className="row small">
                          A click on it leads to
                          <input
                            aria-label={`Block ${n} click leads to`}
                            inputMode="url"
                            placeholder="https://… (can stay empty)"
                            value={b.url ?? ''}
                            onChange={(e) => {
                              set(i, { url: e.target.value });
                            }}
                          />
                        </label>
                      </div>
                    ) : b.type === 'spacer' ? (
                      <label className="row small">
                        Height
                        <input
                          type="range"
                          min={8}
                          max={120}
                          step={4}
                          aria-label={`Block ${n} space height`}
                          value={b.size}
                          onChange={(e) => {
                            set(i, { size: Number(e.target.value) });
                          }}
                        />
                        {b.size} px
                      </label>
                    ) : b.type === 'video' ? (
                      <div className="row">
                        <input
                          aria-label={`Block ${n} video link`}
                          type="url"
                          placeholder="https://youtube.com/watch?v=…"
                          value={b.url}
                          onChange={(e) => {
                            set(i, { url: e.target.value });
                          }}
                        />
                        <input
                          aria-label={`Block ${n} video words`}
                          value={b.label}
                          onChange={(e) => {
                            set(i, { label: e.target.value });
                          }}
                        />
                      </div>
                    ) : b.type === 'countdown' ? (
                      <div className="row" style={{ justifyContent: 'center' }}>
                        <input
                          aria-label={`Block ${n} countdown date`}
                          type="date"
                          value={b.date}
                          onChange={(e) => {
                            set(i, { date: e.target.value });
                          }}
                        />
                        <input
                          aria-label={`Block ${n} countdown words`}
                          placeholder="until the sale ends"
                          value={b.words}
                          onChange={(e) => {
                            set(i, { words: e.target.value });
                          }}
                        />
                      </div>
                    ) : b.type === 'social' ? (
                      <div className="social-editor">
                        {b.links.map((l, k) => (
                          <div className="row" key={k}>
                            <select
                              aria-label={`Block ${n} social ${String(k + 1)} name`}
                              value={l.label}
                              onChange={(e) => {
                                set(i, {
                                  links: b.links.map((x, j) =>
                                    j === k ? { ...x, label: e.target.value } : x,
                                  ),
                                });
                              }}
                            >
                              {SOCIAL.map((name) => (
                                <option key={name}>{name}</option>
                              ))}
                            </select>
                            <input
                              aria-label={`Block ${n} social ${String(k + 1)} link`}
                              type="url"
                              value={l.url}
                              onChange={(e) => {
                                set(i, {
                                  links: b.links.map((x, j) =>
                                    j === k ? { ...x, url: e.target.value } : x,
                                  ),
                                });
                              }}
                            />
                            <button
                              type="button"
                              className="small"
                              aria-label={`Remove social ${String(k + 1)}`}
                              onClick={() => {
                                set(i, { links: b.links.filter((_, j) => j !== k) });
                              }}
                            >
                              ✕
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className="small"
                          onClick={() => {
                            set(i, { links: [...b.links, { label: 'Website', url: 'https://' }] });
                          }}
                        >
                          + Add a link
                        </button>
                      </div>
                    ) : b.type === 'product' ? (
                      <div style={style}>
                        <CardEditor
                          label={`Block ${n} product`}
                          card={b.card}
                          price
                          onChange={(card) => {
                            set(i, { card });
                          }}
                        />
                      </div>
                    ) : b.type === 'columns' ? (
                      <div style={style}>
                        <div className="row" role="group" aria-label={`Block ${n} columns`}>
                          {[2, 3].map((k) => (
                            <button
                              key={k}
                              type="button"
                              className={b.cards.length === k ? 'small primary' : 'small'}
                              onClick={() => {
                                set(i, {
                                  cards: Array.from(
                                    { length: k },
                                    (_, j) => b.cards[j] ?? emptyCard(),
                                  ),
                                });
                              }}
                            >
                              {k} columns
                            </button>
                          ))}
                        </div>
                        <div className={`columns-edit n${String(b.cards.length)}`}>
                          {b.cards.map((c, k) => (
                            <CardEditor
                              key={k}
                              label={`Block ${n} column ${String(k + 1)}`}
                              card={c}
                              price={false}
                              onChange={(card) => {
                                set(i, { cards: b.cards.map((x, j) => (j === k ? card : x)) });
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    ) : b.type === 'saved' ? (
                      <SavedChoice
                        label={`Block ${n} saved block`}
                        blocks={savedBlocks.data}
                        value={b.id}
                        onChange={(id) => {
                          set(i, { id });
                        }}
                      />
                    ) : b.type === 'suggested' ? (
                      <SuggestedInput
                        label={`Block ${n} suggestions`}
                        count={b.count}
                        button={b.label}
                        url={b.url}
                        onChange={(p) => {
                          set(i, p);
                        }}
                      />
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
        <div className="designer-preview">
          <div className="row spread">
            <strong className="small">Preview</strong>
            <span className="row" role="group" aria-label="Preview as">
              <button
                type="button"
                className={phone ? 'small' : 'small primary'}
                aria-pressed={!phone}
                onClick={() => {
                  setPhone(false);
                }}
              >
                Desktop
              </button>
              <button
                type="button"
                className={phone ? 'small primary' : 'small'}
                aria-pressed={phone}
                onClick={() => {
                  setPhone(true);
                }}
              >
                Phone
              </button>
              <label className="check small">
                <input
                  type="checkbox"
                  checked={dark}
                  onChange={(e) => {
                    setDark(e.target.checked);
                  }}
                />
                Dark mode
              </label>
            </span>
          </div>
          <EmailFrame html={html} phone={phone} dark={dark} />
          <div className="row">
            <input
              aria-label="Send a test to"
              type="email"
              placeholder="you@example.com"
              value={testTo === '' ? (me.data?.user.email ?? '') : testTo}
              onChange={(e) => {
                setTestTo(e.target.value);
              }}
            />
            <button
              type="button"
              className="small"
              onClick={() => {
                const heading = blocks.find((b) => b.type === 'heading');
                setNote('Sending…');
                void call<{ sentTo: string }>('sendTestEmail', {
                  subject:
                    heading?.type === 'heading' && heading.text.trim() !== ''
                      ? heading.text
                      : 'Your email',
                  body: source,
                  to: testTo === '' ? (me.data?.user.email ?? '') : testTo,
                })
                  .then((r) => {
                    setNote(`Test sent to ${r.sentTo}.`);
                  })
                  .catch((err: unknown) => {
                    setNote(err instanceof Error ? err.message : 'The test was not sent');
                  });
              }}
            >
              Send a test
            </button>
          </div>
          {note === null ? null : (
            <p className="small muted" role="status">
              {note}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Roughly how mail apps in dark mode recolour an email: colours flip, pictures don't. */
const DARK_CSS =
  '<style>html{background:#fff;filter:invert(1) hue-rotate(180deg)}img{filter:invert(1) hue-rotate(180deg)}</style>';

function EmailFrame({
  html,
  phone = false,
  dark = false,
}: {
  html: string;
  phone?: boolean;
  dark?: boolean;
}) {
  return (
    <iframe
      title="Email preview"
      className={phone ? 'email-preview phone' : 'email-preview'}
      sandbox=""
      srcDoc={`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${dark ? DARK_CSS : ''}<body style="font-family:system-ui,sans-serif;max-width:560px;margin:16px auto;padding:0 12px;color:#222;line-height:1.5">${html}</body>`}
    />
  );
}

/** How a saved email looks, with its buttons and headings. */
export function EmailView({ body }: { body: string }) {
  const r = useLoad<{ html: string }>('renderEmail', { body });
  return <EmailFrame html={r.data?.html ?? ''} />;
}

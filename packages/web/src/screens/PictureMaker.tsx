import { useEffect, useRef, useState } from 'react';
import { call, saveFile } from '../api.js';
import {
  LAYOUTS,
  LOOKS,
  photoPlace,
  pictureSvg,
  type Layout,
  type PictureDesign,
} from '../picture.js';
import { ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { base64 } from './RecordCards.js';

type Format = 'image/png' | 'image/jpeg';
/** What an email picture may weigh (core's emailPictures.ts), a little under it. */
const MOST = 680 * 1024;

const START: PictureDesign = {
  layout: 'banner',
  colours: { back: '#f5f1e8', accent: '#1f5c4a' },
  heading: 'Your words here',
  line: '',
  button: '',
};

/** Draws the design: the photo first, cut to fit, then the words and shapes over it. */
async function draw(canvas: HTMLCanvasElement, d: PictureDesign, photo: ImageBitmap | null) {
  const { width, height } = LAYOUTS[d.layout];
  const over = new Image();
  over.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pictureSvg(d, photo !== null))}`;
  await over.decode();
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (g === null) return;
  const place = photoPlace(d.layout);
  if (photo !== null && place !== null) {
    const scale = Math.max(place.width / photo.width, place.height / photo.height);
    const w = place.width / scale;
    const h = place.height / scale;
    g.drawImage(
      photo,
      (photo.width - w) / 2,
      (photo.height - h) / 2,
      w,
      h,
      place.x,
      place.y,
      place.width,
      place.height,
    );
  }
  g.drawImage(over, 0, 0, width, height);
}

const file = (canvas: HTMLCanvasElement, type: Format, quality = 0.9) =>
  new Promise<Blob>((done, fail) => {
    canvas.toBlob(
      (b) => {
        if (b === null) fail(new Error('The picture could not be made'));
        else done(b);
      },
      type,
      quality,
    );
  });

interface Idea {
  layout: Layout;
  look: string;
  heading: string;
  line: string;
  button: string;
  warning: string | null;
}

/** Makes a picture from words, colours, shapes and your own photo. */
export function PictureMaker({
  ideas,
  onUse,
}: {
  /** Whether this person may ask the AI for one. */
  ideas: boolean;
  /** For an email: gets the picture's file. Without it the picture is saved to this computer. */
  onUse?: (picture: { name: string; data: string; alt: string }) => Promise<void>;
}) {
  const brand = useLoad<{ bg?: string; accent?: string }>('brandKit');
  const [design, setDesign] = useState(START);
  const [photo, setPhoto] = useState<ImageBitmap | null>(null);
  const [about, setAbout] = useState('');
  const [warning, setWarning] = useState<string | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const action = useAction();
  const chooser = useRef<HTMLInputElement>(null);
  const set = (patch: Partial<PictureDesign>) => {
    setDesign((d) => ({ ...d, ...patch }));
  };
  const coloursOf = (look: string) => ({
    ...(LOOKS[look] ?? LOOKS.brand ?? { colours: START.colours }).colours,
    ...(look === 'brand' && brand.data?.bg !== undefined ? { back: brand.data.bg } : {}),
    ...(look === 'brand' && brand.data?.accent !== undefined ? { accent: brand.data.accent } : {}),
  });

  // The business's own colours, once they are known.
  useEffect(() => {
    if (brand.data !== null) {
      const { bg, accent } = brand.data;
      setDesign((d) => ({
        ...d,
        colours: { back: bg ?? d.colours.back, accent: accent ?? d.colours.accent },
      }));
    }
  }, [brand.data]);
  useEffect(() => {
    if (canvas.current !== null) void draw(canvas.current, design, photo).catch(() => undefined);
  }, [design, photo]);

  /** Drawn again just before it is used, so it is never the design of a moment ago. */
  const finished = async (type: Format, most = Infinity): Promise<Blob> => {
    const c = canvas.current;
    if (c === null) throw new Error('The picture could not be made');
    await draw(c, design, photo);
    const first = await file(c, type);
    return first.size <= most ? first : file(c, 'image/jpeg', 0.7);
  };
  const said = [design.heading, design.line].filter((t) => t.trim() !== '').join('. ');

  return (
    <div className="picture-maker">
      {ideas ? (
        <div className="row">
          <Field label="What is the picture for?">
            <input
              value={about}
              maxLength={500}
              placeholder="Our spring tulips are in"
              onChange={(e) => {
                setAbout(e.target.value);
              }}
            />
          </Field>
          <button
            type="button"
            disabled={action.busy || about.trim().length < 3}
            onClick={() => {
              void action.run(async () => {
                const idea = await call<Idea>('pictureIdea', { about });
                set({
                  layout: idea.layout,
                  heading: idea.heading,
                  line: idea.line,
                  button: idea.button,
                  colours: coloursOf(idea.look),
                });
                setWarning(idea.warning);
              });
            }}
          >
            Let the AI fill it in
          </button>
        </div>
      ) : null}
      {warning === null ? null : (
        <p className="ai-review" role="note">
          {warning}
        </p>
      )}
      <canvas
        ref={canvas}
        className="picture-preview"
        role="img"
        aria-label={`Preview of the picture: ${said}`}
      />
      <div className="form-grid">
        <Field label="Layout">
          <select
            value={design.layout}
            onChange={(e) => {
              set({ layout: e.target.value as Layout });
            }}
          >
            {Object.entries(LAYOUTS).map(([key, l]) => (
              <option key={key} value={key}>
                {l.label} ({l.width} by {l.height})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Big words">
          <input
            value={design.heading}
            maxLength={120}
            onChange={(e) => {
              set({ heading: e.target.value });
            }}
          />
        </Field>
        <Field label="Smaller words">
          <input
            value={design.line}
            maxLength={200}
            onChange={(e) => {
              set({ line: e.target.value });
            }}
          />
        </Field>
        <Field label="Words on the button shape">
          <input
            value={design.button}
            maxLength={30}
            onChange={(e) => {
              set({ button: e.target.value });
            }}
          />
        </Field>
        <Field label="Background colour">
          <input
            type="color"
            value={design.colours.back}
            onChange={(e) => {
              set({ colours: { ...design.colours, back: e.target.value } });
            }}
          />
        </Field>
        <Field label="Strong colour">
          <input
            type="color"
            value={design.colours.accent}
            onChange={(e) => {
              set({ colours: { ...design.colours, accent: e.target.value } });
            }}
          />
        </Field>
      </div>
      <div className="row" role="group" aria-label="Ready colours">
        {Object.entries(LOOKS).map(([key, l]) => (
          <button
            key={key}
            type="button"
            className="chip"
            onClick={() => {
              set({ colours: coloursOf(key) });
            }}
          >
            {l.label}
          </button>
        ))}
      </div>
      <div className="row">
        <button type="button" onClick={() => chooser.current?.click()}>
          {photo === null ? 'Add your photo' : 'Change the photo'}
        </button>
        <input
          ref={chooser}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          aria-label="Your photo"
          hidden
          onChange={(e) => {
            const chosen = e.target.files?.[0];
            if (chosen === undefined) return;
            void action.run(async () => {
              setPhoto(
                await createImageBitmap(chosen).catch(() => {
                  throw new Error('That photo could not be read');
                }),
              );
              set({ layout: 'photo' });
            });
          }}
        />

        {onUse === undefined ? (
          <>
            <button
              type="button"
              className="primary"
              disabled={action.busy}
              onClick={() => {
                void action.run(async () => {
                  saveFile('picture.png', await finished('image/png'), 'image/png');
                });
              }}
            >
              Save as PNG
            </button>
            <button
              type="button"
              disabled={action.busy}
              onClick={() => {
                void action.run(async () => {
                  saveFile('picture.jpg', await finished('image/jpeg'), 'image/jpeg');
                });
              }}
            >
              Save as JPG
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() => {
              void action.run(async () => {
                const blob = await finished(photo === null ? 'image/png' : 'image/jpeg', MOST);
                await onUse({
                  name: blob.type === 'image/png' ? 'picture.png' : 'picture.jpg',
                  data: await base64(blob),
                  alt: said,
                });
              });
            }}
          >
            Use this picture
          </button>
        )}
      </div>
      <ErrorNote error={action.error} />
    </div>
  );
}

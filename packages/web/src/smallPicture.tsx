import { useState } from 'react';
import { Field, ErrorNote, useAction } from './ui.js';

/** Makes any picture a JPEG small enough to go with every page (core's util/picture.ts). */
export async function smallPicture(file: File, side = 480): Promise<string> {
  const img = await createImageBitmap(file).catch(() => {
    throw new Error('That picture could not be read');
  });
  const canvas = document.createElement('canvas');
  const paint = canvas.getContext('2d');
  // Smaller and plainer until it fits; the first that does is the best one.
  for (const scale of [1, 0.75, 0.5, 0.35]) {
    const by = Math.min(1, (side * scale) / Math.max(img.width, img.height));
    canvas.width = Math.max(1, Math.round(img.width * by));
    canvas.height = Math.max(1, Math.round(img.height * by));
    if (paint === null) break;
    paint.fillStyle = '#fff';
    paint.fillRect(0, 0, canvas.width, canvas.height);
    paint.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.7, 0.5]) {
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.length <= 40_000) return url;
    }
  }
  throw new Error('That picture could not be made small enough. Choose another one.');
}

/** Choosing, showing and removing one small picture. */
export function SmallPictureInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | null;
  onChange: (picture: string | null) => unknown;
}) {
  const action = useAction();
  const [key, setKey] = useState(0);
  return (
    <div className="wide">
      {value === null ? null : (
        <p className="row">
          <img src={value} alt={label} style={{ maxHeight: 96, borderRadius: 8 }} />
          <button
            type="button"
            onClick={() => {
              void action.run(async () => {
                await onChange(null);
              });
            }}
          >
            Remove picture
          </button>
        </p>
      )}
      <Field label={label}>
        <input
          key={key}
          type="file"
          accept="image/*"
          disabled={action.busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file === undefined) return;
            void action
              .run(async () => {
                await onChange(await smallPicture(file));
              })
              .then(() => {
                setKey((k) => k + 1);
              });
          }}
        />
      </Field>
      <ErrorNote error={action.error} />
    </div>
  );
}

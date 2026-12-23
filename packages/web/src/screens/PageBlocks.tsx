import type { ReactNode } from 'react';

/** The page editor's inputs for the richer blocks (core/forms/pageBlocks.ts). */
export type RichBlock =
  | { type: 'video'; url: string; title: string }
  | { type: 'columns'; columns: { title?: string; text: string }[] }
  | { type: 'reviews'; items: { text: string; name: string; stars?: number | undefined }[] }
  | { type: 'map'; address: string }
  | { type: 'prices'; items: { name: string; price: string; note?: string }[] };

export const RICH_NAMES: Record<RichBlock['type'], string> = {
  video: 'Video',
  columns: 'Columns',
  reviews: 'Reviews',
  map: 'Map',
  prices: 'Prices',
};

export function newRichBlock(type: RichBlock['type']): RichBlock {
  switch (type) {
    case 'video':
      return { type, url: 'https://', title: '' };
    case 'columns':
      return { type, columns: [{ text: '' }, { text: '' }] };
    case 'reviews':
      return { type, items: [{ text: '', name: '' }] };
    case 'map':
      return { type, address: '' };
    case 'prices':
      return { type, items: [{ name: '', price: '' }] };
  }
}
export const isRich = (b: { type: string }): b is RichBlock => Object.hasOwn(RICH_NAMES, b.type);

/** Rows of the same few inputs, with buttons to add and remove one. */
function Rows<T>({
  rows,
  min,
  max,
  what,
  blank,
  where,
  onChange,
  children,
}: {
  rows: T[];
  min: number;
  max: number;
  what: string;
  blank: T;
  where: string;
  onChange: (rows: T[]) => void;
  children: (row: T, name: string, change: (patch: Partial<T>) => void) => ReactNode;
}) {
  return (
    <div className="wide">
      {rows.map((row, i) => {
        const name = `${where}, ${what} ${String(i + 1)}`;
        return (
          <div className="row" key={i} style={{ marginBottom: 8 }}>
            {children(row, name, (patch) => {
              onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
            })}
            {rows.length <= min ? null : (
              <button
                type="button"
                aria-label={`Remove ${name}`}
                onClick={() => {
                  onChange(rows.filter((_, j) => j !== i));
                }}
              >
                Remove
              </button>
            )}
          </div>
        );
      })}
      {rows.length >= max ? null : (
        <button
          type="button"
          aria-label={`Add ${what} to ${where}`}
          onClick={() => {
            onChange([...rows, blank]);
          }}
        >
          Add {what}
        </button>
      )}
    </div>
  );
}

export function RichBlockEditor({
  block,
  index,
  onChange,
}: {
  block: RichBlock;
  index: number;
  onChange: (b: RichBlock) => void;
}) {
  const where = `block ${String(index + 1)}`;
  const input = (
    label: string,
    value: string,
    change: (text: string) => void,
    more: { required?: boolean; type?: string; placeholder?: string } = { required: true },
  ) => (
    <input
      aria-label={`${label}, ${where}`}
      placeholder={label}
      value={value}
      {...more}
      onChange={(e) => {
        change(e.target.value);
      }}
    />
  );
  switch (block.type) {
    case 'video':
      return (
        <div className="wide">
          {input(
            'Video address',
            block.url,
            (url) => {
              onChange({ ...block, url });
            },
            { required: true, type: 'url' },
          )}
          {input('What the video shows', block.title, (title) => {
            onChange({ ...block, title });
          })}
          <p className="muted">
            Visitors see a card and watch on the video’s own website, so nobody follows them before
            they click.
          </p>
        </div>
      );
    case 'map':
      return (
        <div className="wide">
          {input('Address', block.address, (address) => {
            onChange({ ...block, address });
          })}
          <p className="muted">Visitors see the address and a link that opens the map.</p>
        </div>
      );
    case 'columns':
      return (
        <Rows
          rows={block.columns}
          min={2}
          max={3}
          what="column"
          blank={{ text: '' }}
          where={where}
          onChange={(columns) => {
            onChange({ ...block, columns });
          }}
        >
          {(c, name, change) => (
            <>
              <input
                aria-label={`Heading of ${name}`}
                placeholder="Heading (optional)"
                value={c.title ?? ''}
                onChange={(e) => {
                  change({ title: e.target.value });
                }}
              />
              <textarea
                aria-label={`Text of ${name}`}
                required
                rows={3}
                value={c.text}
                onChange={(e) => {
                  change({ text: e.target.value });
                }}
              />
            </>
          )}
        </Rows>
      );
    case 'reviews':
      return (
        <div className="wide">
          <p className="muted">
            Only words a real customer wrote, from someone who agreed that you show them. Made-up
            reviews are against the law in many countries.
          </p>
          <Rows
            rows={block.items}
            min={1}
            max={12}
            what="review"
            blank={{ text: '', name: '' }}
            where={where}
            onChange={(items) => {
              onChange({ ...block, items });
            }}
          >
            {(r, name, change) => (
              <>
                <textarea
                  aria-label={`Words of ${name}`}
                  placeholder="What they said"
                  required
                  rows={2}
                  value={r.text}
                  onChange={(e) => {
                    change({ text: e.target.value });
                  }}
                />
                <input
                  aria-label={`Who wrote ${name}`}
                  placeholder="Who said it"
                  required
                  value={r.name}
                  onChange={(e) => {
                    change({ name: e.target.value });
                  }}
                />
                <select
                  aria-label={`Stars of ${name}`}
                  value={r.stars ?? ''}
                  onChange={(e) => {
                    change({ stars: e.target.value === '' ? undefined : Number(e.target.value) });
                  }}
                >
                  <option value="">No stars</option>
                  {[5, 4, 3, 2, 1].map((n) => (
                    <option key={n} value={n}>
                      {n} of 5 stars
                    </option>
                  ))}
                </select>
              </>
            )}
          </Rows>
        </div>
      );
    case 'prices':
      return (
        <Rows
          rows={block.items}
          min={1}
          max={20}
          what="price"
          blank={{ name: '', price: '' }}
          where={where}
          onChange={(items) => {
            onChange({ ...block, items });
          }}
        >
          {(p, name, change) => (
            <>
              <input
                aria-label={`What ${name} is for`}
                placeholder="What it is"
                required
                value={p.name}
                onChange={(e) => {
                  change({ name: e.target.value });
                }}
              />
              <input
                aria-label={`Amount of ${name}`}
                placeholder="£25"
                required
                value={p.price}
                onChange={(e) => {
                  change({ price: e.target.value });
                }}
              />
              <input
                aria-label={`Note for ${name}`}
                placeholder="What is included (optional)"
                value={p.note ?? ''}
                onChange={(e) => {
                  change({ note: e.target.value });
                }}
              />
            </>
          )}
        </Rows>
      );
  }
}

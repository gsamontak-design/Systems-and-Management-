import { useEffect, useRef, useState } from 'react';
import { call, type ProductStock, type StockPlace } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { base64 } from './RecordCards.js';

type Can = (op: string) => boolean;

/** The places stock is in (shop, van, store room), and finding a product by its barcode. */

export const placeOptions = (places: StockPlace[] | null) =>
  (places ?? []).filter((p) => p.archivedAt === null).map((p) => ({ value: p.id, label: p.name }));

/** "Shop 3 · Van 2", or nothing while everything is in one place. */
export function WhereItIs({ stock, places }: { stock: ProductStock; places: StockPlace[] | null }) {
  const rows = (places ?? []).filter((p) => (stock.places[p.id] ?? 0) !== 0);
  if ((places ?? []).length < 2 || rows.length === 0) return null;
  return (
    <span className="muted small">
      {rows.map((p) => `${p.name} ${String(stock.places[p.id])}`).join(' · ')}
    </span>
  );
}

export function PlacesCard({
  places,
  can,
  saved,
}: {
  places: StockPlace[];
  can: Can;
  saved: () => void;
}) {
  const [round, setRound] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <Card title="Places">
      <p className="muted">
        Where you keep stock: a shop, a van, a store room. Everything you counted before is in the
        first place. Rename it to what you call it.
      </p>
      <ul className="plain" aria-label="Stock places">
        {places.map((p) => (
          <li key={p.id} className="row">
            {renaming === p.id ? (
              <SpecForm
                specs={[{ key: 'name', label: `New name for ${p.name}`, required: true }]}
                initial={{ name: p.name }}
                submit="Save name"
                onCancel={() => {
                  setRenaming(null);
                }}
                onSubmit={async (patch) => {
                  await call('updateStockPlace', { id: p.id, patch });
                  setRenaming(null);
                  saved();
                }}
              />
            ) : (
              <>
                <strong>{p.name}</strong>
                {p.main ? <Badge>first place</Badge> : null}
                {p.archivedAt === null ? null : <Badge>archived</Badge>}
                {can('updateStockPlace') ? (
                  <>
                    <button
                      type="button"
                      className="small"
                      aria-label={`Rename ${p.name}`}
                      onClick={() => {
                        setRenaming(p.id);
                      }}
                    >
                      Rename
                    </button>
                    {p.main ? null : (
                      <ActionButton
                        label={p.archivedAt === null ? `Archive ${p.name}` : `Bring back ${p.name}`}
                        run={() =>
                          call('updateStockPlace', {
                            id: p.id,
                            patch: { archived: p.archivedAt === null },
                          })
                        }
                        done={saved}
                      />
                    )}
                  </>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
      {can('createStockPlace') ? (
        <SpecForm
          key={round}
          specs={[{ key: 'name', label: 'New place', required: true, placeholder: 'Van' }]}
          submit="Add place"
          onSubmit={async (v) => {
            await call('createStockPlace', v);
            setRound(round + 1);
            saved();
          }}
        />
      ) : null}
    </Card>
  );
}

/** Moves some of a product to another place. */
export function MoveForm({
  stock,
  places,
  saved,
}: {
  stock: ProductStock;
  places: StockPlace[];
  saved: () => void;
}) {
  const [round, setRound] = useState(0);
  const options = placeOptions(places);
  if (options.length < 2) return null;
  const from = options.find((o) => (stock.places[o.value] ?? 0) > 0)?.value ?? '';
  return (
    <section aria-label="Move to another place">
      <h3>Move to another place</h3>
      <SpecForm
        key={`${from}${String(round)}`}
        specs={[
          {
            key: 'fromId',
            label: 'From',
            type: 'select',
            required: true,
            options: options.map((o) => ({
              ...o,
              label: `${o.label} (${String(stock.places[o.value] ?? 0)})`,
            })),
          },
          { key: 'toId', label: 'To', type: 'select', required: true, options },
          { key: 'quantity', label: 'How many to move', type: 'number', required: true },
        ]}
        initial={{ fromId: from, toId: options.find((o) => o.value !== from)?.value ?? '' }}
        submit="Move"
        onSubmit={async (v) => {
          await call('moveStock', { move: { ...v, productId: stock.productId } });
          setRound(round + 1);
          saved();
        }}
      />
    </section>
  );
}

/** On a draft invoice: which place its products will come from. Shown once there are two. */
export function InvoicePlace({ invoiceId, changed }: { invoiceId: string; changed: () => void }) {
  const places = useLoad<StockPlace[]>('stockPlaces');
  const now = useLoad<StockPlace>('invoiceStockPlace', { id: invoiceId });
  const [chosen, setChosen] = useState<string | null>(null);
  const action = useAction();
  const options = placeOptions(places.data);
  if (now.data === null || options.length < 2) return null;
  return (
    <>
      <Field label="Take the stock from">
        <select
          value={chosen ?? now.data.id}
          disabled={action.busy}
          onChange={(e) => {
            const placeId = e.target.value;
            const before = chosen;
            setChosen(placeId);
            void action
              .run(() => call('setInvoiceStockPlace', { id: invoiceId, placeId }))
              .then((ok) => {
                if (ok) changed();
                else setChosen(before);
              });
          }}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      <ErrorNote error={action.error} />
    </>
  );
}

// ---------------------------------------------------------------- Barcodes

/** What browsers that can read barcodes themselves offer (not in TypeScript's own list yet). */
interface Detector {
  detect: (from: HTMLVideoElement) => Promise<{ rawValue: string }[]>;
}
const canUseCamera = (): boolean =>
  'BarcodeDetector' in window &&
  // Browsers only give a camera to a page on this computer or on a secure address.
  (navigator as { mediaDevices?: unknown }).mediaDevices !== undefined;

interface Found {
  code: string;
  product: { id: string; name: string } | null;
}

/**
 * Finds a product by its barcode: typed, by a scanner that types and presses Enter, from a
 * photo, or with the camera where the browser can read barcodes itself.
 */
export function ScanCard({
  products,
  can,
  found,
}: {
  products: { id: string; name: string }[];
  can: Can;
  found: (productId: string) => void;
}) {
  const [code, setCode] = useState('');
  const [unknown, setUnknown] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [camera, setCamera] = useState(false);
  const action = useAction();
  const look = (args: Record<string, unknown>) => {
    setUnknown(null);
    setSaid(null);
    void action.run(async () => {
      const r = await call<Found>('findByBarcode', args);
      setCode('');
      if (r.product === null) {
        setUnknown(r.code);
        return;
      }
      setSaid(`Found ${r.product.name}.`);
      found(r.product.id);
    });
  };
  return (
    <Card title="Scan a barcode">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim() !== '') look({ code });
        }}
      >
        <Field label="Barcode or code">
          <input
            value={code}
            autoComplete="off"
            placeholder="Scan or type, then Enter"
            onChange={(e) => {
              setCode(e.target.value);
            }}
          />
        </Field>
        <button type="submit" disabled={action.busy || code.trim() === ''}>
          Find product
        </button>
        <Field label="Or a photo of the barcode">
          <input
            type="file"
            accept="image/*"
            capture="environment"
            disabled={action.busy}
            onChange={(e) => {
              const input = e.currentTarget;
              const photo = input.files?.[0];
              if (photo === undefined) return;
              void base64(photo).then((data) => {
                input.value = '';
                look({ data });
              });
            }}
          />
        </Field>
        {canUseCamera() && !camera ? (
          <button
            type="button"
            onClick={() => {
              setCamera(true);
            }}
          >
            Use the camera
          </button>
        ) : null}
      </form>
      <p className="muted small">
        A scanner that plugs in types the number by itself: click in the box first. On a phone, the
        photo button opens the camera. The photo is read on your Mac and not kept.
      </p>
      {camera ? (
        <CameraScan
          close={() => {
            setCamera(false);
          }}
          seen={(value) => {
            setCamera(false);
            look({ code: value });
          }}
        />
      ) : null}
      <ErrorNote error={action.error} />
      {said === null ? null : <p role="status">{said}</p>}
      {unknown === null ? null : (
        <div role="status">
          <p>No product has the barcode {unknown} yet.</p>
          {can('updateProduct') && products.length > 0 ? (
            <SpecForm
              specs={[
                {
                  key: 'productId',
                  label: 'Which product is it?',
                  type: 'select',
                  options: products.map((p) => ({ value: p.id, label: p.name })),
                },
              ]}
              submit="Remember this barcode"
              onSubmit={async (v) => {
                if (typeof v.productId !== 'string') throw new Error('Choose the product');
                await call('updateProduct', { id: v.productId, patch: { barcode: unknown } });
                setUnknown(null);
                setSaid('Saved. Scanning it finds the product from now on.');
                found(v.productId);
              }}
            />
          ) : null}
        </div>
      )}
    </Card>
  );
}

/** The camera, only while this is open. Pictures stay in the browser. */
function CameraScan({ seen, close }: { seen: (code: string) => void; close: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const tell = useRef(seen);
  tell.current = seen;
  useEffect(() => {
    let live = true;
    let stream: MediaStream | null = null;
    const watch = async () => {
      const Make = (window as unknown as { BarcodeDetector: new () => Detector }).BarcodeDetector;
      const detector = new Make();
      const got = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      stream = got;
      const view = video.current;
      if (!live || view === null) {
        got.getTracks().forEach((t) => {
          t.stop();
        });
        return;
      }
      view.srcObject = got;
      await view.play();
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- closing changes it
      while (live) {
        const [first] = await detector.detect(view);
        if (first !== undefined && first.rawValue !== '') {
          tell.current(first.rawValue);
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    watch().catch(() => {
      if (live) {
        setProblem(
          'The camera could not be opened. Allow it in the browser, or use a photo or type the number.',
        );
      }
    });
    return () => {
      live = false;
      stream?.getTracks().forEach((t) => {
        t.stop();
      });
    };
  }, []);
  return (
    <div>
      {problem === null ? (
        <video ref={video} muted playsInline aria-label="Camera picture" className="scan-video" />
      ) : (
        <ErrorNote error={problem} />
      )}
      <button type="button" onClick={close}>
        Close the camera
      </button>
    </div>
  );
}

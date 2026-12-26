import { useState } from 'react';
import { call } from '../api.js';
import { ErrorNote, Field, useAction } from '../ui.js';
import { base64 } from './RecordCards.js';

interface Imported {
  body: string;
  pictures: { key: string; name: string; data: string }[];
  notes: string[];
  pages: number;
}

const bytesOf = (data: string) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

/** Brings a design made in Canva or another program into the email designer. */
export function DesignImport({
  empty,
  shrink,
  use,
}: {
  /** Whether there is nothing in the email yet that would be lost. */
  empty: boolean;
  shrink: (file: File) => Promise<{ name: string; data: string }>;
  use: (body: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<{ name: string; data: string } | null>(null);
  const [page, setPage] = useState(1);
  const [got, setGot] = useState<Imported | null>(null);
  const [done, setDone] = useState<string[] | null>(null);
  const { busy, error, run } = useAction();
  const take = async (d: Imported) => {
    let body = d.body;
    for (const p of d.pictures) {
      const gif = p.data.startsWith('R0lG');
      const small = await shrink(
        new File([bytesOf(p.data)], p.name, { type: gif ? 'image/gif' : '' }),
      );
      const { id } = await call<{ id: string }>('addEmailPicture', small);
      body = body.replaceAll(`(sam:${p.key})`, `(sam:${id})`);
    }
    use(body);
    setGot(null);
    setDone(d.notes);
  };
  const read = async (f: { name: string; data: string }, at: number) => {
    setDone(null);
    const d = await call<Imported>('importDesign', { ...f, page: at });
    setGot(d);
    // Nothing to lose and nothing to choose: straight into the email.
    if (empty && d.pages === 1) await take(d);
  };
  return (
    <>
      <button
        type="button"
        className="small"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setDone(null);
        }}
      >
        Bring in a design
      </button>
      {open ? (
        <div className="design-import">
          <p className="small">
            Made your email in Canva or another program? Save it there as an email in HTML (a zip is
            fine), a PNG or JPEG picture, or a PDF, and choose the file here.
          </p>
          <Field label="Design file">
            <input
              type="file"
              accept=".html,.htm,.zip,.pdf,.png,.jpg,.jpeg,.gif,.webp"
              disabled={busy}
              onChange={(e) => {
                const input = e.target;
                const chosen = input.files?.[0];
                if (chosen === undefined) return;
                setGot(null);
                setPage(1);
                void run(async () => {
                  const f = { name: chosen.name, data: await base64(chosen) };
                  setFile(f);
                  await read(f, 1);
                }).then(() => {
                  input.value = '';
                });
              }}
            />
          </Field>
          {busy ? <p className="muted small">Reading the design…</p> : null}
          {got === null || file === null ? null : (
            <div role="alert">
              {got.pages === 1 ? null : (
                <Field label={`Page of the PDF, 1 to ${String(got.pages)}`}>
                  <input
                    type="number"
                    min={1}
                    max={got.pages}
                    value={page}
                    onChange={(e) => {
                      setPage(Number(e.target.value));
                    }}
                  />
                </Field>
              )}
              <div className="row">
                {empty ? null : 'Replace your message with this design?'}
                <button
                  type="button"
                  className="small primary"
                  disabled={busy}
                  onClick={() => {
                    void run(async () => {
                      await take(
                        got.pages === 1 || page === 1
                          ? got
                          : await call<Imported>('importDesign', { ...file, page }),
                      );
                    });
                  }}
                >
                  Use this design
                </button>
                <button
                  type="button"
                  className="small"
                  onClick={() => {
                    setGot(null);
                  }}
                >
                  Leave it
                </button>
              </div>
            </div>
          )}
          <ErrorNote error={error} />
          {done === null ? null : (
            <ul className="small" role="status">
              {done.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </>
  );
}

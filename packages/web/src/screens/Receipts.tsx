import { useState } from 'react';
import { call, day, downloadFrom, ownMoney, type Expense, type ReadReceipt } from '../api.js';
import { SpecForm, type FieldSpec } from '../kit.js';
import { Card, ErrorNote, useAction } from '../ui.js';
import { base64 } from './RecordCards.js';

interface Picked {
  file: { name: string; data: string };
  /** To show the photo next to the form; a PDF or HEIC photo only has a name. */
  picture: string | null;
  read: ReadReceipt;
}

/** Adds an expense from a photo or PDF: SAM reads it, a person checks it, then it is saved. */
export function ReceiptCard({
  fields,
  cancel,
  saved,
}: {
  fields: FieldSpec[];
  cancel: () => void;
  saved: () => void;
}) {
  const [picked, setPicked] = useState<Picked | null>(null);
  const [alike, setAlike] = useState<string[]>([]);
  const action = useAction();
  const choose = (chosen: File | undefined) => {
    if (chosen === undefined) return;
    setAlike([]);
    setPicked(null); // The next receipt gets a fresh form.
    void action.run(async () => {
      if (chosen.size > 10 * 1024 * 1024) {
        throw new Error('The file is larger than 10 MB. Take a smaller photo.');
      }
      const file = { name: chosen.name, data: await base64(chosen) };
      const read = await call<ReadReceipt>('readReceipt', file);
      const shown = /^image\/(png|jpeg|gif|webp)$/.test(chosen.type);
      setPicked({ file, read, picture: shown ? `data:${chosen.type};base64,${file.data}` : null });
    });
  };
  const save = async (v: Record<string, unknown>) => {
    const { shop, tax, ...expense } = v;
    const answer = await call<{ saved: Expense } | { duplicates: string[] }>('saveReceipt', {
      receipt: { file: picked?.file, expense, shop, tax, sure: alike.length > 0 },
    });
    if ('duplicates' in answer) setAlike(answer.duplicates);
    else saved();
  };
  const r = picked?.read;
  return (
    <Card title="Add from a receipt">
      <label className="row">
        <span>Choose a photo or PDF of the receipt</span>
        <input
          type="file"
          aria-label="Photo or PDF of the receipt"
          accept="image/png,image/jpeg,image/gif,image/webp,image/heic,.heic,application/pdf"
          disabled={action.busy}
          onChange={(e) => {
            choose(e.currentTarget.files?.[0]);
          }}
        />
      </label>
      <p className="muted small">SAM reads it on this Mac. The picture is not sent anywhere.</p>
      {action.busy ? <p role="status">Reading the receipt…</p> : null}
      <ErrorNote error={action.error} />
      {picked === null || r === undefined ? (
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      ) : (
        <div className="receipt">
          <div>
            {picked.picture === null ? (
              <p>{picked.file.name}</p>
            ) : (
              <img src={picked.picture} alt="The receipt you chose" />
            )}
          </div>
          <div>
            <p>
              {r.readable
                ? 'Please check what SAM read. What it could not find is left empty.'
                : 'SAM found no words in this picture. Fill it in yourself, or try a sharper photo.'}
            </p>
            {r.date === null && r.totalCents === null ? null : (
              <p className="muted small">
                On the receipt:{' '}
                {[r.date, r.totalCents, r.taxCents]
                  .flatMap((x, i) =>
                    x === null ? [] : [`${['date', 'total', 'tax'][i] ?? ''} “${x.written}”`],
                  )
                  .join(', ')}
              </p>
            )}
            <SpecForm
              specs={[
                { key: 'shop', label: 'Shop' },
                ...fields.map((f) =>
                  f.key === 'spentOn' ? { ...f, label: 'Paid on', required: true } : f,
                ),
                { key: 'tax', label: 'Tax in the amount', type: 'number' },
              ]}
              initial={{
                shop: r.shop?.value ?? '',
                amount: r.totalCents === null ? '' : (r.totalCents.value / 100).toFixed(2),
                currency: r.currency?.value ?? '',
                spentOn: r.date?.value ?? '',
                tax: r.taxCents === null ? '' : (r.taxCents.value / 100).toFixed(2),
                supplierId: r.supplierId ?? '',
              }}
              submit={alike.length === 0 ? 'Save expense' : 'Save it anyway'}
              onCancel={cancel}
              onSubmit={save}
            >
              {alike.length === 0 ? null : (
                <div role="alert" className="wide">
                  <strong>You may have saved this one already:</strong>
                  <ul>
                    {alike.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                </div>
              )}
            </SpecForm>
          </div>
        </div>
      )}
    </Card>
  );
}

/** In the list: the shop and tax from the receipt, and the receipt itself to download. */
export function ReceiptNote({ expense: e }: { expense: Expense }) {
  const action = useAction();
  const { receiptName } = e;
  if (receiptName === null) return null;
  return (
    <div className="muted small">
      {[
        e.shop === e.supplierName ? null : e.shop,
        e.taxCents === null ? null : `${ownMoney(e.taxCents, e.currency)} tax`,
      ]
        .filter((s) => s !== null)
        .map((s) => `${s} · `)
        .join('')}
      <button
        type="button"
        className="link"
        aria-label={`Download the receipt for ${e.category}, ${day(e.spentOn)}`}
        onClick={() => {
          void action.run(() => downloadFrom('downloadReceipt', { expenseId: e.id }, receiptName));
        }}
      >
        Receipt
      </button>
      <ErrorNote error={action.error} />
    </div>
  );
}

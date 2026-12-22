import { useState } from 'react';
import { call, downloadFrom } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface Party {
  name: string;
  vatId: string | null;
  registrationId: string | null;
  street: string;
  city: string;
  postcode: string;
  country: string;
}
interface View {
  seller: (Party & { iban: string | null }) | null;
  buyer: (Party & { reference: string | null }) | null;
  names: { seller: string; buyer: string };
  needsReason: boolean;
  rounding: number;
  refused: string | null;
}

/** The standard's codes for "no VAT", in words (NO_VAT in core has the same ones). */
const REASONS = [
  ['Z', 'Taxed at 0%'],
  ['E', 'Exempt from VAT'],
  ['AE', 'The buyer pays the VAT (reverse charge)'],
  ['G', 'Export outside the EU'],
  ['O', 'Not subject to VAT'],
] as const;

type Row = readonly [key: string, label: string, required: boolean, max: number];
const FIELDS: readonly Row[] = [
  ['name', 'Name on the invoice', true, 200],
  ['street', 'Street and number', true, 200],
  ['postcode', 'Postcode', true, 20],
  ['city', 'Town', true, 100],
  ['country', 'Country, two letters like DE', true, 2],
  ['vatId', 'VAT number, with its country', false, 20],
  ['registrationId', 'Company registration number', false, 50],
];

function PartyForm({
  who,
  extra,
  initial,
  save,
  onSaved,
}: {
  who: string;
  extra: Row;
  initial: Record<string, string | null>;
  save: (details: Record<string, string>) => Promise<unknown>;
  onSaved: () => void;
}) {
  const rows = [...FIELDS, extra];
  const [values, setValues] = useState(() =>
    Object.fromEntries(rows.map(([key]) => [key, initial[key] ?? ''])),
  );
  const { busy, error, run } = useAction();
  return (
    <form
      aria-label={who}
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await save(values);
          onSaved();
        });
      }}
    >
      {rows.map(([key, label, required, max]) => (
        <Field key={key} label={required ? label : `${label} (if any)`}>
          <input
            value={values[key]}
            required={required}
            maxLength={max}
            onChange={(e) => {
              setValues({ ...values, [key]: e.target.value });
            }}
          />
        </Field>
      ))}
      <ErrorNote error={error} />
      <button type="submit" disabled={busy}>
        Save {who.toLowerCase()}
      </button>
    </form>
  );
}

/** On an issued invoice: the same invoice as a file for bookkeeping programs. */
export function EInvoiceCard({ id, name, can }: { id: string; name: string; can: Can }) {
  const data = useLoad<View>('eInvoiceView', { id });
  const [noVat, setNoVat] = useState('');
  const [reason, setReason] = useState('');
  const view = data.data;
  if (view !== null && view.refused !== null) return null;
  const ready = view?.seller != null && view.buyer !== null;
  return (
    <Card title="E-invoice file">
      <p className="muted">
        The same invoice as a file that bookkeeping programs can read, in the European standard
        format (EN 16931, UBL). You send it to your customer yourself: SAM passes it to no
        government system or invoice network.
      </p>
      <ErrorNote error={data.error} />
      {view === null ? (
        data.error === null ? (
          <Loading what="details" />
        ) : null
      ) : (
        <>
          <details open={view.seller === null}>
            <summary>Your details{view.seller === null ? ' (needed)' : ''}</summary>
            {can('saveEInvoiceSeller') ? (
              <PartyForm
                who="Your details"
                extra={['iban', 'Bank account (IBAN)', false, 50]}
                initial={{ name: view.names.seller, ...view.seller }}
                save={(details) => call('saveEInvoiceSeller', { details })}
                onSaved={data.reload}
              />
            ) : (
              <p className="muted">Someone who may change invoices fills these in.</p>
            )}
          </details>
          <details open={view.buyer === null}>
            <summary>Customer details{view.buyer === null ? ' (needed)' : ''}</summary>
            {can('saveEInvoiceBuyer') ? (
              <PartyForm
                who="Customer details"
                extra={['reference', 'Reference the customer asked for', false, 200]}
                initial={{ name: view.names.buyer, ...view.buyer }}
                save={(details) => call('saveEInvoiceBuyer', { id, details })}
                onSaved={data.reload}
              />
            ) : (
              <p className="muted">Someone who may change invoices fills these in.</p>
            )}
          </details>
          {ready && view.needsReason ? (
            <>
              <Field label="Why some lines have no VAT">
                <select
                  value={noVat}
                  onChange={(e) => {
                    setNoVat(e.target.value);
                  }}
                >
                  <option value="">Choose…</option>
                  {REASONS.map(([code, words]) => (
                    <option key={code} value={code}>
                      {words}
                    </option>
                  ))}
                </select>
              </Field>
              {noVat === '' || noVat === 'Z' ? null : (
                <Field label="The rule that says so (if you know it)">
                  <input
                    value={reason}
                    maxLength={300}
                    onChange={(e) => {
                      setReason(e.target.value);
                    }}
                  />
                </Field>
              )}
            </>
          ) : null}
          {view.rounding === 0 ? null : (
            <p className="muted">
              The standard adds up VAT by rate, not by line. The file shows the difference of{' '}
              {Math.abs(view.rounding)} cent{Math.abs(view.rounding) === 1 ? '' : 's'} as rounding;
              the total stays the same.
            </p>
          )}
          {ready ? (
            <ActionButton
              label={`Download ${name} e-invoice`}
              run={() =>
                downloadFrom(
                  'eInvoice',
                  { id, ask: { ...(noVat === '' ? {} : { noVat }), reason } },
                  `${name}.xml`,
                )
              }
            />
          ) : null}
          <details>
            <summary>Where this file is not enough</summary>
            <ul>
              <li>Italy and Poland: invoices go through the government’s own system and format.</li>
              <li>Belgium and France: businesses exchange them through a network or a platform.</li>
              <li>Germany: public offices ask for extra details (XRechnung).</li>
              <li>Outside the EU: countries have rules of their own.</li>
              <li>Goods sold to a business in another EU country need details SAM doesn’t have.</li>
              <li>Credit notes are not in the file, and can’t be made as one yet.</li>
            </ul>
            <p className="muted">Rules change. Ask your accountant what applies to you.</p>
          </details>
        </>
      )}
    </Card>
  );
}

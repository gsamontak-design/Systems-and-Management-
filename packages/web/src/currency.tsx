import { useEffect, useState } from 'react';
import { call, day, savedShowIn, setShowIn, shownCurrency, type CurrencySetup } from './api.js';
import { ActionButton } from './kit.js';
import { Card, Empty, ErrorNote, Field, useAction, useLoad } from './ui.js';
import { locale } from './language.js';

/** Every currency code the browser knows, for the pickers' suggestions. */
const CODES: string[] = (() => {
  try {
    return Intl.supportedValuesOf('currency');
  } catch {
    return ['AUD', 'CAD', 'CHF', 'EUR', 'GBP', 'INR', 'JPY', 'NZD', 'USD'];
  }
})();

/** A 3-letter currency code box with suggestions. Empty means the default. */
export function CurrencyInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (code: string) => void;
  placeholder?: string;
}) {
  return (
    <>
      <input
        list="sam-currencies"
        value={value}
        maxLength={3}
        pattern="[A-Za-z]{3}"
        placeholder={placeholder}
        title="A 3-letter currency code, e.g. EUR"
        onChange={(e) => {
          onChange(e.target.value.toUpperCase());
        }}
      />
      <datalist id="sam-currencies">
        {CODES.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
    </>
  );
}

const NAMES = (() => {
  try {
    return new Intl.DisplayNames(locale(), { type: 'currency' });
  } catch {
    return null;
  }
})();
const label = (c: string) => `${c} · ${NAMES?.of(c) ?? c}`;

/**
 * Top bar "Show amounts in": every amount in the app is shown in one currency at today's rate
 * (stored amounts never change). A currency with no rate yet is fetched first when allowed.
 */
export function ShowIn({ canFetch, onChange }: { canFetch: boolean; onChange: () => void }) {
  const [setup, setSetup] = useState<CurrencySetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void call<CurrencySetup>('currencies')
      .then((s) => {
        setSetup(s);
        setShowIn(savedShowIn(), s);
        if (shownCurrency() !== null) onChange();
      })
      .catch(() => {
        // No rates to read (e.g. signed out): amounts stay in their own currency.
      });
  }, [onChange]);
  // SAM is often open for days: amounts drawn from now on use the newest rates.
  useEffect(() => {
    const timer = setInterval(() => {
      void call<CurrencySetup>('currencies')
        .then((s) => {
          setSetup(s);
          setShowIn(shownCurrency(), s);
        })
        .catch(() => {
          // Signed out or SAM is closing: the rates it has stay.
        });
    }, 30 * 60_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  if (setup === null) return null;
  const rated = [setup.home, ...setup.rates.map((r) => r.currency)];
  const pick = async (code: string) => {
    setError(null);
    let s = setup;
    const has = (x: CurrencySetup) => x.home === code || x.rates.some((r) => r.currency === code);
    if (code !== '' && !rated.includes(code)) {
      // A rate may have been typed in Settings since this loaded; fetch one only if not.
      s = await call<CurrencySetup>('currencies');
      if (!has(s)) {
        await call('fetchExchangeRates', { extra: [code] });
        s = await call<CurrencySetup>('currencies');
      }
      setSetup(s);
      if (!has(s)) {
        setError(`No rate for ${code} from the free service. Type one in Settings > Currencies.`);
        return;
      }
    }
    setShowIn(code === '' ? null : code, s);
    onChange();
  };
  return (
    <label className="show-in" title="Show every amount in this currency, at today’s rate">
      <select
        aria-label="Show money in"
        aria-invalid={error === null ? undefined : true}
        value={shownCurrency() ?? ''}
        onChange={(e) => {
          void pick(e.target.value).catch((err: unknown) => {
            setError(err instanceof Error ? err.message : String(err));
          });
        }}
      >
        <option value="">Each in its own currency</option>
        <optgroup label="Have a rate">
          {rated.map((c) => (
            <option key={c} value={c}>
              {label(c)}
            </option>
          ))}
        </optgroup>
        {canFetch ? (
          <optgroup label="Fetch today’s rate">
            {CODES.filter((c) => !rated.includes(c)).map((c) => (
              <option key={c} value={c}>
                {label(c)}
              </option>
            ))}
          </optgroup>
        ) : null}
      </select>
      {error === null ? null : (
        <span role="alert" className="error small">
          {error}
        </span>
      )}
    </label>
  );
}

/** Tells people when some money is left out of totals because a currency has no rate. */
export function MissingRates({ codes }: { codes: string[] | undefined }) {
  if (codes === undefined || codes.length === 0) return null;
  return (
    <p className="muted small" role="note">
      Left out of totals: {codes.join(', ')} (no exchange rate yet).{' '}
      <a href="#/settings">Add rates in Settings</a>
    </p>
  );
}

/** Settings > Currencies: exchange rates by hand or from the central bank, daily or not. */
export function CurrenciesCard({ canChange }: { canChange: boolean }) {
  const loaded = useLoad<CurrencySetup>('currencies');
  const [code, setCode] = useState('');
  const [rate, setRate] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  if (loaded.data === null) return <ErrorNote error={loaded.error} />;
  const { home, rates, missing, autoUpdate, checkedAt } = loaded.data;
  const fetchRates = (extra: string[] = []) =>
    call<{ day: string; updated: string[]; unavailable: string[] }>('fetchExchangeRates', {
      extra,
    }).then((r) => {
      setNote(
        `Rates for ${day(r.day)}: ${r.updated.length === 0 ? 'nothing new' : `updated ${r.updated.join(', ')}`}` +
          (r.unavailable.length === 0
            ? '.'
            : `. Not available from the free service, type these by hand: ${r.unavailable.join(', ')}.`),
      );
      loaded.reload();
    });
  return (
    <Card
      title="Currencies"
      actions={
        canChange ? (
          <ActionButton
            label="Update rates now"
            run={() => {
              setNote(null);
              return fetchRates();
            }}
          />
        ) : null
      }
    >
      <p className="muted">
        Deals, products, quotes and invoices can each be in their own currency. Reports, the
        forecast and the deal board add everything up in your home currency, <strong>{home}</strong>
        , using the rate on each record&apos;s date. Change the home currency under Your business.
      </p>
      <p className="muted">
        Rates come from the free Frankfurter service, which puts together what central banks publish
        each day. Only currency codes and dates are sent, none of your data. For tax, use the rates
        your tax office asks for.
      </p>
      {checkedAt === null ? null : <p className="muted">Last checked {day(checkedAt)}.</p>}
      {missing.length === 0 ? null : (
        <p role="alert" className="error">
          No rate yet for {missing.join(', ')}, so those are left out of totals.
        </p>
      )}
      {note === null ? null : <p role="status">{note}</p>}
      {rates.length === 0 ? (
        <Empty>No exchange rates yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Currency</th>
              <th>Rate</th>
              <th>Since</th>
              <th>From</th>
              {canChange ? <th /> : null}
            </tr>
          </thead>
          <tbody>
            {rates.map((r) => (
              <tr key={r.currency}>
                <td>{r.currency}</td>
                <td>
                  1 {home} = {r.rate.toPrecision(6).replace(/\.?0+$/, '')} {r.currency}
                </td>
                <td>{day(r.day)}</td>
                <td>{r.source === 'manual' ? 'Typed in' : 'Central bank'}</td>
                {canChange ? (
                  <td>
                    <ActionButton
                      label="Remove"
                      confirm={`Remove every ${r.currency} exchange rate? ${r.currency} records stay, but totals will leave them out.`}
                      run={() => call('removeExchangeRate', { currency: r.currency })}
                      done={loaded.reload}
                    />
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canChange ? (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            setNote(null);
            void run(() =>
              rate === ''
                ? fetchRates([code])
                : call('setExchangeRate', { rate: { currency: code, rate: Number(rate) } }),
            ).then((ok) => {
              if (!ok) return;
              setCode('');
              setRate('');
              loaded.reload();
            });
          }}
        >
          <Field label="Currency">
            <CurrencyInput value={code} onChange={setCode} placeholder="e.g. EUR" />
          </Field>
          <Field label={`How many make 1 ${home} (blank = fetch it)`}>
            <input
              type="number"
              min="0"
              step="any"
              value={rate}
              onChange={(e) => {
                setRate(e.target.value);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || code.length !== 3}>
              Save rate
            </button>
            <label className="row">
              <input
                type="checkbox"
                defaultChecked={autoUpdate}
                onChange={(e) => {
                  void run(() => call('setRatesAutoUpdate', { on: e.target.checked }));
                }}
              />
              Update rates automatically
            </label>
          </div>
        </form>
      ) : null}
    </Card>
  );
}

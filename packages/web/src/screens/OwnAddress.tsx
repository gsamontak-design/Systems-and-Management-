import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { ErrorNote, Field, useAction } from '../ui.js';

interface Check {
  ok: boolean;
  steps: { ok: boolean; says: string }[];
}

/** The business's own web address in links, in place of the online relay's. */
export function OwnAddress({ own, changed }: { own: string | undefined; changed: () => void }) {
  const [address, setAddress] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  const { busy, error, run } = useAction();
  const look = (operation: 'checkOwnAddress' | 'setOwnAddress') =>
    run(async () => {
      const found = await call<Check>(operation, { address });
      setCheck(found);
      if (operation === 'setOwnAddress' && found.ok) changed();
    });
  if (own !== undefined) {
    return (
      <details>
        <summary>Your own web address: {own.replace('https://', '')}</summary>
        <p>
          New links, pages and forms use it. The relay’s address keeps working too, so links you
          sent before still open.
        </p>
        <p className="muted">
          If you go back, new links use the relay’s address again. Leave your address connected at
          Cloudflare all the same: links already sent with it stop working without it.
        </p>
        <ActionButton
          label="Go back to the relay’s address"
          confirm="Use the relay’s address in new links again?"
          run={() => call('clearOwnAddress')}
          done={() => {
            setCheck(null);
            changed();
          }}
        />
      </details>
    );
  }
  return (
    <details>
      <summary>Use your own web address in links</summary>
      <p className="muted">
        Links, pages and forms can start with an address of yours, such as go.example.com. You add
        it at Cloudflare yourself; SAM looks whether it works and only then uses it.
      </p>
      <ol>
        <li>Your domain has to be in the same Cloudflare account as your relay.</li>
        <li>
          At Cloudflare, open Workers &amp; Pages, then your relay, then Settings, then Domains
          &amp; Routes. Choose Add, then Custom domain.
        </li>
        <li>
          Type an address you don’t use for anything yet, such as go.example.com. Not your website’s
          own address: the relay would take its place.
        </li>
        <li>
          Come back here, check it, and then use it. Online AI apps your team connected to SAM have
          to be connected again after a change of address.
        </li>
      </ol>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void look('checkOwnAddress');
        }}
      >
        <Field label="Your own address">
          <input
            required
            placeholder="go.example.com"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setCheck(null);
            }}
          />
        </Field>
        <button type="submit" disabled={busy}>
          Check address
        </button>{' '}
        {check?.ok === true ? (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              void look('setOwnAddress');
            }}
          >
            Use it in links
          </button>
        ) : null}
      </form>
      <ErrorNote error={error} />
      {check === null ? null : (
        <ul role="status">
          {check.steps.map((s) => (
            <li key={s.says}>
              {s.ok ? 'Good: ' : 'Not yet: '}
              {s.says}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

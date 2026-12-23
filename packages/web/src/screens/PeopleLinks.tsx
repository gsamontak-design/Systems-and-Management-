import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, useAction, useLoad } from '../ui.js';
import { RecordPicker } from './RecordPicker.js';

type Can = (op: string) => boolean;

export interface LinkKind {
  id: string;
  fromLabel: string;
  toLabel: string;
  builtIn: boolean;
  used: number;
}
interface PersonLink {
  id: string;
  label: string;
  contactId: string;
  name: string;
  archived: boolean;
}

/** Every name a link can have, seen from one side, with which side that is. */
const sides = (kinds: LinkKind[]) =>
  kinds.flatMap((k) =>
    k.fromLabel === k.toLabel
      ? [{ value: `${k.id}:from`, label: k.fromLabel }]
      : [
          { value: `${k.id}:from`, label: k.fromLabel },
          { value: `${k.id}:to`, label: k.toLabel },
        ],
  );

/** Family and business links of a person: who is what to them. */
export function PeopleLinksCard({
  contactId,
  name,
  can,
}: {
  contactId: string;
  name: string;
  can: Can;
}) {
  const kinds = useLoad<LinkKind[]>('linkKinds');
  const links = useLoad<PersonLink[]>('contactLinks', { contactId });
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState('spouse:from');
  const [other, setOther] = useState('');
  const { busy, error, run } = useAction();
  return (
    <Card
      title="Family and business links"
      actions={
        can('linkContacts') && !adding ? (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
            }}
          >
            Link someone
          </button>
        ) : undefined
      }
    >
      <ErrorNote error={links.error ?? kinds.error} />
      {links.data?.length === 0 && !adding ? (
        <Empty>Nobody yet. Link a husband or wife, a parent, or whoever sent them to you.</Empty>
      ) : null}
      <ul className="list" aria-label="Linked people">
        {links.data?.map((l) => (
          <li key={l.id} className="row between">
            <span>
              {l.label}: <a href={`#/contacts/${l.contactId}`}>{l.name}</a>{' '}
              {l.archived ? <Badge tone="warn">Archived</Badge> : null}
            </span>
            {can('unlinkContacts') ? (
              <ActionButton
                label={`Remove link to ${l.name}`}
                run={() => call('unlinkContacts', { contactId, linkId: l.id })}
                done={links.reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {adding ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const [kindId = '', side] = kind.split(':');
            void run(() =>
              call('linkContacts', {
                contactId,
                otherId: other,
                kindId,
                otherIsFrom: side === 'from',
              }),
            ).then((ok) => {
              if (!ok) return;
              setAdding(false);
              setOther('');
              links.reload();
            });
          }}
        >
          <RecordPicker
            type="contact"
            label="Who"
            value={other}
            without={contactId}
            onChange={setOther}
          />
          <Field label={`What they are to ${name}`}>
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
              }}
            >
              {sides(kinds.data ?? []).map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </Field>
          <ErrorNote error={error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || other === ''}>
              Add link
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {can('addLinkKind') ? <OwnKinds kinds={kinds.data ?? []} changed={kinds.reload} /> : null}
    </Card>
  );
}

function OwnKinds({ kinds, changed }: { kinds: LinkKind[]; changed: () => void }) {
  const own = kinds.filter((k) => !k.builtIn);
  return (
    <details>
      <summary>Your own kinds of link</summary>
      <ul className="list" aria-label="Your own kinds of link">
        {own.map((k) => (
          <li key={k.id} className="row between">
            <span>
              {k.fromLabel}
              {k.fromLabel === k.toLabel ? '' : ` / ${k.toLabel}`}{' '}
              <span className="muted small">used {k.used} times</span>
            </span>
            <ActionButton
              label={`Remove “${k.fromLabel}”`}
              run={() => call('deleteLinkKind', { id: k.id })}
              done={changed}
            />
          </li>
        ))}
      </ul>
      <SpecForm
        key={own.length}
        specs={[
          { key: 'fromLabel', label: 'One is the…', required: true, placeholder: 'Landlord' },
          {
            key: 'toLabel',
            label: 'And the other is the… (empty when it is the same)',
            placeholder: 'Tenant',
          },
        ]}
        submit="Add this kind"
        onSubmit={async (v) => {
          await call('addLinkKind', v);
          changed();
        }}
      />
    </details>
  );
}

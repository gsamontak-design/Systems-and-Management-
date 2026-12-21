import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { ownerName, useTeam } from '../owners.js';
import { Card, Empty, ErrorNote, useAction, useLoad } from '../ui.js';

interface Rules {
  countries: string[];
  regions: string[];
  postcodes: string[];
  industries: string[];
  minEmployees: number | null;
  maxEmployees: number | null;
}
interface Territory {
  id: string;
  name: string;
  ownerId: string;
  rules: Rules;
}
interface Fits {
  contacts: number;
  companies: number;
  sample: { type: string; id: string; name: string }[];
}
interface Plan {
  total: number;
  changes: {
    type: 'contact' | 'company';
    id: string;
    name: string;
    ownerId: string | null;
    newOwnerId: string;
    territory: string;
  }[];
}

const LISTS = [
  ['countries', 'Countries'],
  ['regions', 'Regions or states'],
  ['postcodes', 'Postcodes starting with'],
  ['industries', 'Industries'],
] as const;

/** Form values as the rules core takes; lists are typed with commas. */
function toRules(v: Record<string, unknown>) {
  const list = (key: string) =>
    typeof v[key] === 'string'
      ? v[key]
          .split(',')
          .map((x) => x.trim())
          .filter((x) => x !== '')
      : [];
  const size = (key: string) => (v[key] === undefined || v[key] === '' ? null : Number(v[key]));
  return {
    ...Object.fromEntries(LISTS.map(([key]) => [key, list(key)])),
    minEmployees: size('minEmployees'),
    maxEmployees: size('maxEmployees'),
  };
}

function describe(r: Rules): string {
  const parts: string[] = LISTS.filter(([key]) => r[key].length > 0).map(
    ([key, label]) => `${label}: ${r[key].join(', ')}`,
  );
  if (r.minEmployees !== null || r.maxEmployees !== null) {
    parts.push(
      r.maxEmployees === null
        ? `${String(r.minEmployees)} people or more`
        : `${String(r.minEmployees ?? 0)} to ${String(r.maxEmployees)} people`,
    );
  }
  return parts.join(' · ');
}

/** Rules that say who looks after new contacts and companies, by where or what they are. */
export function TerritoriesCard() {
  const list = useLoad<Territory[]>('territories');
  const team = useTeam();
  const [open, setOpen] = useState<Territory | 'new' | null>(null);
  const [fits, setFits] = useState<Fits | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [unownedOnly, setUnownedOnly] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const action = useAction();
  const territories = list.data ?? [];
  const editing = open === 'new' ? null : open;
  const specs: FieldSpec[] = [
    { key: 'name', label: 'Territory name', required: true },
    {
      key: 'ownerId',
      label: 'Goes to',
      type: 'select',
      required: true,
      options: team.members.map((m) => ({ value: m.id, label: m.name })),
    },
    ...LISTS.map(([key, label]) => ({
      key,
      label: `${label} (commas between)`,
    })),
    { key: 'minEmployees', label: 'Smallest company size', type: 'number' },
    { key: 'maxEmployees', label: 'Largest company size', type: 'number' },
  ];
  const close = () => {
    setOpen(null);
    setFits(null);
  };
  const edit = (t: Territory | 'new') => {
    setFits(null);
    setPlan(null);
    setNote(null);
    setOpen(t);
  };
  const move = (i: number) => {
    const ids = territories.map((t) => t.id);
    [ids[i - 1], ids[i]] = [ids[i] ?? '', ids[i - 1] ?? ''];
    return call('orderTerritories', { ids });
  };
  return (
    <Card
      title="Territories"
      actions={
        <button
          type="button"
          onClick={() => {
            edit('new');
          }}
        >
          New territory
        </button>
      }
    >
      <p className="muted">
        Give new contacts and companies an owner by where they are, what they do or how big they
        are. The first territory that fits wins. If none fits, new leads are shared out as set
        above.
      </p>
      <ErrorNote error={list.error ?? action.error} />
      {list.data?.length === 0 && open === null ? <Empty>No territories yet.</Empty> : null}
      <ol className="list">
        {territories.map((t, i) => (
          <li key={t.id}>
            <strong>{t.name}</strong> goes to {ownerName(team, t.ownerId)}
            <br />
            <span className="muted">{describe(t.rules)}</span>
            <div className="row">
              {i === 0 ? null : (
                <ActionButton label={`Move ${t.name} up`} run={() => move(i)} done={list.reload} />
              )}
              <button
                type="button"
                className="small"
                aria-label={`Change ${t.name}`}
                onClick={() => {
                  edit(t);
                }}
              >
                Change
              </button>
              <ActionButton
                label={`Delete ${t.name}`}
                confirm={`Delete ${t.name}? Nobody's owner changes.`}
                run={() => call('deleteTerritory', { id: t.id })}
                done={list.reload}
              />
            </div>
          </li>
        ))}
      </ol>
      {open === null ? null : (
        <SpecForm
          key={editing?.id ?? 'new'}
          specs={specs}
          initial={
            editing === null
              ? { ownerId: team.meId ?? '' }
              : {
                  name: editing.name,
                  ownerId: editing.ownerId,
                  ...Object.fromEntries(LISTS.map(([key]) => [key, editing.rules[key].join(', ')])),
                  minEmployees: editing.rules.minEmployees?.toString() ?? '',
                  maxEmployees: editing.rules.maxEmployees?.toString() ?? '',
                }
          }
          submit="Save territory"
          onCancel={close}
          onSubmit={async (v) => {
            await call('saveTerritory', {
              ...(editing === null ? {} : { id: editing.id }),
              territory: { name: v.name, ownerId: v.ownerId, rules: toRules(v) },
            });
            close();
            list.reload();
          }}
        >
          {(values) => (
            <div className="wide">
              <button
                type="button"
                onClick={() => {
                  void action.run(async () => {
                    setFits(await call<Fits>('previewTerritory', { rules: toRules(values) }));
                  });
                }}
              >
                See who fits today
              </button>
              {fits === null ? null : (
                <p role="status">
                  {fits.contacts} {fits.contacts === 1 ? 'contact' : 'contacts'} and{' '}
                  {fits.companies} {fits.companies === 1 ? 'company' : 'companies'} fit
                  {fits.sample.length === 0
                    ? '.'
                    : `, for example ${fits.sample
                        .slice(0, 5)
                        .map((s) => s.name)
                        .join(', ')}.`}
                </p>
              )}
            </div>
          )}
        </SpecForm>
      )}
      {territories.length === 0 ? null : (
        <>
          <h3>Contacts and companies you already have</h3>
          <div className="row">
            <label className="check">
              <input
                type="checkbox"
                checked={unownedOnly}
                onChange={(e) => {
                  setUnownedOnly(e.target.checked);
                  setPlan(null);
                }}
              />
              Only those without an owner
            </label>
            <button
              type="button"
              onClick={() => {
                setNote(null);
                void action.run(async () => {
                  setPlan(await call<Plan>('previewReapply', { unownedOnly }));
                });
              }}
            >
              Show what would change
            </button>
          </div>
        </>
      )}
      {note === null ? null : <p role="status">{note}</p>}
      {plan === null ? null : plan.total === 0 ? (
        <p role="status">Nothing would change.</p>
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>Contact or company</th>
                <th>Owner now</th>
                <th>New owner</th>
                <th>Territory</th>
              </tr>
            </thead>
            <tbody>
              {plan.changes.map((c) => (
                <tr key={c.id}>
                  <td>
                    <a href={`#/${c.type === 'contact' ? 'contacts' : 'companies'}/${c.id}`}>
                      {c.name}
                    </a>
                  </td>
                  <td>{ownerName(team, c.ownerId)}</td>
                  <td>{ownerName(team, c.newOwnerId)}</td>
                  <td>{c.territory}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {plan.total > plan.changes.length ? (
            <p className="muted">and {plan.total - plan.changes.length} more</p>
          ) : null}
          <ActionButton
            label={`Change ${String(plan.total)} ${plan.total === 1 ? 'owner' : 'owners'}`}
            primary
            run={() => call('reapplyTerritories', { unownedOnly, expected: plan.total })}
            done={() => {
              setNote(`Done: ${String(plan.total)} changed.`);
              setPlan(null);
            }}
          />
        </>
      )}
    </Card>
  );
}

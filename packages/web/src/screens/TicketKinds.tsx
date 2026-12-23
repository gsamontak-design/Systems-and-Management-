import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import type { CustomField } from '../recordFields.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';
import type { TicketType } from './TicketViews.js';

type Can = (op: string) => boolean;

interface Condition {
  fact: string;
  how: 'is' | 'filled' | 'empty' | 'over' | 'under';
  value: string;
}
interface PlanRule {
  id: string;
  name: string;
  conditions: Condition[];
  steps: string[];
}

const HOW: Record<Condition['how'], string> = {
  is: 'is',
  filled: 'is filled in',
  empty: 'is empty',
  over: 'is over',
  under: 'is under',
};

/** Kinds of ticket with the details each asks for, and the rules that adapt a ticket's plan. */
export function TicketKinds({ can }: { can: Can }) {
  const types = useLoad<TicketType[]>('ticketTypes');
  const fields = useLoad<CustomField[]>('customFields', { objectType: 'ticket' });
  const rules = useLoad<PlanRule[]>('planRules');
  const [kind, setKind] = useState<TicketType | 'new' | null>(null);
  const [rule, setRule] = useState<PlanRule | 'new' | null>(null);
  const label = (key: string) => fields.data?.find((f) => f.key === key)?.label ?? key;
  return (
    <>
      <Header title="Kinds of ticket" />
      <SupportTabs current="ticket-kinds" can={can} />
      <p className="muted">
        Ask for different details for each kind of ticket, such as the serial number for a repair.
        Make the details themselves under <a href="#/fields">Fields</a> (record type: Tickets). A
        detail that no kind asks for shows on every ticket.
      </p>
      <ErrorNote error={types.error ?? fields.error ?? rules.error} />
      <Card
        title="Kinds"
        actions={
          can('saveTicketType') && kind === null ? (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setKind('new');
              }}
            >
              New kind
            </button>
          ) : undefined
        }
      >
        {kind === null || fields.data === null ? null : (
          <KindForm
            key={kind === 'new' ? 'new' : kind.id}
            kind={kind === 'new' ? null : kind}
            fields={fields.data}
            close={() => {
              setKind(null);
              types.reload();
            }}
          />
        )}
        {types.data === null ? (
          <Loading what="kinds" />
        ) : types.data.length === 0 ? (
          <Empty>No kinds yet. Every ticket asks for the same details.</Empty>
        ) : (
          <ul className="plain">
            {types.data.map((t) => (
              <li key={t.id} className="row between">
                <span>
                  <strong>{t.name}</strong>{' '}
                  <span className="muted small">
                    {t.fields.length === 0
                      ? 'asks for nothing extra'
                      : `asks for ${t.fields
                          .map((f) => label(f.key) + (f.required ? ' (needed)' : ''))
                          .join(', ')}`}{' '}
                    · {t.tickets === 1 ? '1 ticket' : `${String(t.tickets)} tickets`}
                  </span>
                </span>
                {can('saveTicketType') ? (
                  <span className="row">
                    <button
                      type="button"
                      aria-label={`Change ${t.name}`}
                      onClick={() => {
                        setKind(t);
                      }}
                    >
                      Change
                    </button>
                    <ActionButton
                      label="Delete"
                      confirm={`Delete the kind “${t.name}”? Its tickets stay, without a kind.`}
                      run={() => call('deleteTicketType', { id: t.id })}
                      done={types.reload}
                    />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card
        title="Plans that adapt"
        actions={
          can('savePlanRule') && rule === null ? (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setRule('new');
              }}
            >
              New rule
            </button>
          ) : undefined
        }
      >
        <p className="muted">
          Add steps to a ticket&rsquo;s checklist when something becomes known about it. If it turns
          out not to be so, the steps nobody ticked are taken out again.
        </p>
        {rule === null || fields.data === null || types.data === null ? null : (
          <RuleForm
            key={rule === 'new' ? 'new' : rule.id}
            rule={rule === 'new' ? null : rule}
            fields={fields.data}
            types={types.data}
            close={() => {
              setRule(null);
              rules.reload();
            }}
          />
        )}
        {rules.data === null ? (
          <Loading what="rules" />
        ) : rules.data.length === 0 ? (
          <Empty>No rules yet.</Empty>
        ) : (
          <ul className="plain">
            {rules.data.map((r) => (
              <li key={r.id} className="row between">
                <span>
                  <strong>{r.name}</strong>{' '}
                  <span className="muted small">
                    When{' '}
                    {r.conditions.map((c) => inWords(c, label, types.data ?? [])).join(' and ')},
                    add: {r.steps.join('; ')}
                  </span>
                </span>
                {can('savePlanRule') ? (
                  <span className="row">
                    <button
                      type="button"
                      aria-label={`Change ${r.name}`}
                      onClick={() => {
                        setRule(r);
                      }}
                    >
                      Change
                    </button>
                    <ActionButton
                      label="Delete"
                      confirm={`Delete the rule “${r.name}”? Steps it added stay.`}
                      run={() => call('deletePlanRule', { id: r.id })}
                      done={rules.reload}
                    />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function inWords(c: Condition, label: (key: string) => string, types: TicketType[]): string {
  if (c.fact === 'step') return `the step “${c.value}” is done`;
  const value =
    c.fact === 'type'
      ? (types.find((t) => t.id === c.value)?.name ?? 'a kind that is gone')
      : c.value === 'true'
        ? 'ticked'
        : c.value === 'false'
          ? 'not ticked'
          : c.value;
  const what =
    c.fact === 'type'
      ? 'the kind'
      : c.fact === 'priority'
        ? 'the priority'
        : label(c.fact.slice(7));
  return `${what} ${HOW[c.how]}${c.how === 'filled' || c.how === 'empty' ? '' : ` ${value}`}`;
}

function KindForm({
  kind,
  fields,
  close,
}: {
  kind: TicketType | null;
  fields: CustomField[];
  close: () => void;
}) {
  const [name, setName] = useState(kind?.name ?? '');
  const [asked, setAsked] = useState(kind?.fields ?? []);
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action
          .run(() =>
            call('saveTicketType', {
              ...(kind === null ? {} : { id: kind.id }),
              type: { name, fields: asked },
            }),
          )
          .then((ok) => {
            if (ok) close();
          });
      }}
    >
      <Field label="Name of the kind">
        <input
          required
          maxLength={60}
          placeholder="Repair"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      {fields.length === 0 ? (
        <p className="muted">
          There are no details to ask for yet. Make them under <a href="#/fields">Fields</a>.
        </p>
      ) : (
        <ul className="plain">
          {fields.map((f) => {
            const on = asked.find((a) => a.key === f.key);
            return (
              <li key={f.key} className="row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={on !== undefined}
                    onChange={(e) => {
                      setAsked(
                        e.target.checked
                          ? [...asked, { key: f.key, required: false }]
                          : asked.filter((a) => a.key !== f.key),
                      );
                    }}
                  />
                  Ask for {f.label}
                </label>
                {on === undefined || f.formula !== null ? null : (
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={on.required}
                      onChange={(e) => {
                        setAsked(
                          asked.map((a) =>
                            a.key === f.key ? { ...a, required: e.target.checked } : a,
                          ),
                        );
                      }}
                    />
                    {f.label} is needed before it is solved
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ErrorNote error={action.error} />
      <div className="row">
        <button type="submit" className="primary" disabled={action.busy}>
          Save kind
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

function RuleForm({
  rule,
  fields,
  types,
  close,
}: {
  rule: PlanRule | null;
  fields: CustomField[];
  types: TicketType[];
  close: () => void;
}) {
  const [name, setName] = useState(rule?.name ?? '');
  const [steps, setSteps] = useState(rule?.steps.join('\n') ?? '');
  const [conditions, setConditions] = useState<Condition[]>(
    rule?.conditions ?? [{ fact: 'priority', how: 'is', value: 'urgent' }],
  );
  const action = useAction();
  const change = (i: number, patch: Partial<Condition>) => {
    setConditions(conditions.map((c, n) => (n === i ? { ...c, ...patch } : c)));
  };
  const first = (fact: string): string =>
    fact === 'type' ? (types[0]?.id ?? '') : fact === 'priority' ? 'urgent' : '';
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action
          .run(() =>
            call('savePlanRule', {
              ...(rule === null ? {} : { id: rule.id }),
              rule: {
                name,
                conditions,
                steps: steps.split('\n').filter((s) => s.trim() !== ''),
              },
            }),
          )
          .then((ok) => {
            if (ok) close();
          });
      }}
    >
      <Field label="Name of the rule">
        <input
          required
          maxLength={100}
          placeholder="Water leak"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </Field>
      {conditions.map((c, i) => {
        const field = fields.find((f) => `custom.${f.key}` === c.fact);
        const nth = conditions.length === 1 ? '' : ` ${String(i + 1)}`;
        const choices =
          c.fact === 'type'
            ? types.map((t) => [t.id, t.name])
            : c.fact === 'priority'
              ? PRIORITIES.map((p) => [p, p])
              : field?.type === 'select'
                ? field.options.map((o) => [o, o])
                : field?.type === 'boolean'
                  ? [
                      ['true', 'ticked'],
                      ['false', 'not ticked'],
                    ]
                  : null;
        return (
          <div key={i} className="row">
            <span>{i === 0 ? 'When' : 'and'}</span>
            <select
              aria-label={`What to look at${nth}`}
              value={c.fact}
              onChange={(e) => {
                change(i, { fact: e.target.value, how: 'is', value: first(e.target.value) });
              }}
            >
              {types.length === 0 ? null : <option value="type">the kind</option>}
              <option value="priority">the priority</option>
              <option value="step">a step that is done</option>
              {fields.map((f) => (
                <option key={f.key} value={`custom.${f.key}`}>
                  {f.label}
                </option>
              ))}
            </select>
            {field === undefined ? (
              <span>is</span>
            ) : (
              <select
                aria-label={`How to compare${nth}`}
                value={c.how}
                onChange={(e) => {
                  change(i, { how: e.target.value as Condition['how'] });
                }}
              >
                {Object.entries(HOW)
                  .filter(
                    ([k]) =>
                      (k !== 'over' && k !== 'under') ||
                      field.type === 'number' ||
                      field.type === 'date',
                  )
                  .map(([k, words]) => (
                    <option key={k} value={k}>
                      {words}
                    </option>
                  ))}
              </select>
            )}
            {c.how === 'filled' || c.how === 'empty' ? null : choices === null ? (
              <input
                aria-label={`Compare with${nth}`}
                required
                type={field?.type === 'number' || field?.type === 'date' ? field.type : 'text'}
                step={field?.type === 'number' ? 'any' : undefined}
                placeholder={c.fact === 'step' ? 'The words of the step' : ''}
                value={c.value}
                onChange={(e) => {
                  change(i, { value: e.target.value });
                }}
              />
            ) : (
              <select
                aria-label={`Compare with${nth}`}
                required
                value={c.value}
                onChange={(e) => {
                  change(i, { value: e.target.value });
                }}
              >
                <option value="">Choose…</option>
                {choices.map(([value, words]) => (
                  <option key={value} value={value}>
                    {words}
                  </option>
                ))}
              </select>
            )}
            {conditions.length === 1 ? null : (
              <button
                type="button"
                className="link"
                aria-label={`Leave out condition${nth}`}
                onClick={() => {
                  setConditions(conditions.filter((_, n) => n !== i));
                }}
              >
                Remove
              </button>
            )}
          </div>
        );
      })}
      {conditions.length < 5 ? (
        <button
          type="button"
          className="link"
          onClick={() => {
            setConditions([...conditions, { fact: 'priority', how: 'is', value: 'urgent' }]);
          }}
        >
          And something else…
        </button>
      ) : null}
      <Field label="Add these steps (one on each line)">
        <textarea
          required
          rows={4}
          value={steps}
          onChange={(e) => {
            setSteps(e.target.value);
          }}
        />
      </Field>
      <ErrorNote error={action.error} />
      <div className="row">
        <button type="submit" className="primary" disabled={action.busy}>
          Save rule
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

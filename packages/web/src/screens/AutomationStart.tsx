import { BRANCH_OPS, type BranchOp, type EventRule, type Trigger } from '../flow.js';
import { Field, useLoad } from '../ui.js';

type EventTrigger = Extract<Trigger, { type: 'event' }>;

/** Names people know for details SAM records under short names. */
const NAMES: Record<string, string> = {
  url: 'Web address',
  title: 'Page title',
  text: 'What they wrote',
  score: 'Score',
  total: 'Total',
};
export const detailName = (field: string): string =>
  NAMES[field] ??
  (field.startsWith('answers.') ? field.slice(8) : field)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

/** "Only when the web address contains /prices" and "only the 3rd time in 7 days". */
export function StartRules({
  trigger,
  disabled,
  onChange,
}: {
  trigger: EventTrigger;
  disabled: boolean;
  onChange: (t: Trigger) => void;
}) {
  const known = useLoad<string[]>('eventDetails', { eventType: trigger.eventType });
  const rules = trigger.rules ?? [];
  const details = [...new Set([...(known.data ?? []), ...rules.map((r) => r.field)])];
  const setRules = (next: EventRule[]) => {
    const { rules: _old, ...rest } = trigger;
    onChange(next.length === 0 ? rest : { ...rest, rules: next });
  };
  const change = (i: number, patch: Partial<EventRule>) => {
    setRules(rules.map((r, n) => (n === i ? { ...r, ...patch } : r)));
  };
  const often = trigger.atLeast;
  return (
    <div className="settings-form">
      {rules.map((r, i) => {
        const n = String(i + 1);
        return (
          <div key={i} className="row">
            <select
              aria-label={`Detail ${n}`}
              disabled={disabled}
              value={r.field}
              onChange={(e) => {
                change(i, { field: e.target.value });
              }}
            >
              {details.map((d) => (
                <option key={d} value={d}>
                  {detailName(d)}
                </option>
              ))}
            </select>
            <select
              aria-label={`How to compare detail ${n}`}
              disabled={disabled}
              value={r.op}
              onChange={(e) => {
                change(i, { op: e.target.value as BranchOp });
              }}
            >
              {BRANCH_OPS.map(([op, words]) => (
                <option key={op} value={op}>
                  {words}
                </option>
              ))}
            </select>
            {r.op === 'is_empty' || r.op === 'not_empty' ? null : (
              <input
                aria-label={`Value for detail ${n}`}
                disabled={disabled}
                value={r.compare ?? ''}
                onChange={(e) => {
                  change(i, { compare: e.target.value });
                }}
              />
            )}
            <button
              type="button"
              className="link"
              disabled={disabled}
              aria-label={`Remove detail ${n}`}
              onClick={() => {
                setRules(rules.filter((_, k) => k !== i));
              }}
            >
              Remove
            </button>
          </div>
        );
      })}
      {details.length === 0 || rules.length >= 5 ? null : (
        <button
          type="button"
          className="small"
          disabled={disabled}
          onClick={() => {
            setRules([...rules, { field: details[0] ?? '', op: 'contains', compare: '' }]);
          }}
        >
          Only when…
        </button>
      )}
      <label className="check">
        <input
          type="checkbox"
          disabled={disabled}
          checked={often !== undefined}
          onChange={(e) => {
            const { atLeast: _old, ...rest } = trigger;
            onChange(e.target.checked ? { ...rest, atLeast: { times: 3, withinDays: 7 } } : rest);
          }}
        />
        Only once it has happened several times
      </label>
      {often === undefined ? null : (
        <div className="row">
          {(
            [
              ['times', 'Times', 2, 100],
              ['withinDays', 'Within days', 1, 365],
            ] as const
          ).map(([key, label, min, max]) => (
            <Field key={key} label={label}>
              <input
                type="number"
                min={min}
                max={max}
                disabled={disabled}
                value={often[key]}
                onChange={(e) => {
                  onChange({ ...trigger, atLeast: { ...often, [key]: Number(e.target.value) } });
                }}
              />
            </Field>
          ))}
        </div>
      )}
    </div>
  );
}

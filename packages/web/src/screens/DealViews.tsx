import { DATE_RANGES } from '../kit.js';
import { Field } from '../ui.js';
import { SavedViews } from './SavedViews.js';

/** What the Deals board shows (core's saved view settings). */
export interface DealSettings {
  pipelineId?: string;
  ownerId?: string;
  amountMin?: number;
  amountMax?: number;
  closeFrom?: string;
  closeTo?: string;
  /** A stretch of days, such as next_quarter (core's DATE_RANGES). */
  closing?: string;
  sort?: 'amount' | 'close_date';
  label?: string;
}

/** `settings` with `patch` applied; an empty value takes that setting out. */
export function changeSettings(
  settings: DealSettings,
  patch: Partial<Record<keyof DealSettings, string | number>>,
): DealSettings {
  return Object.fromEntries(Object.entries({ ...settings, ...patch }).filter(([, v]) => v !== ''));
}

/** Filters and order for the board, and the views saved from them. */
export function DealViews({
  settings,
  onChange,
  can,
}: {
  settings: DealSettings;
  onChange: (settings: DealSettings) => void;
  can: (op: string) => boolean;
}) {
  const change = (patch: Parameters<typeof changeSettings>[1]) => {
    onChange(changeSettings(settings, patch));
  };
  const { pipelineId, ownerId, label: _label, ...narrowed } = settings;
  const active = Object.keys(narrowed).length;
  const amount = (key: 'amountMin' | 'amountMax', label: string) => (
    <Field label={label}>
      <input
        type="number"
        min="0"
        step="1"
        value={settings[key] ?? ''}
        onChange={(e) => {
          change({ [key]: e.target.value === '' ? '' : Number(e.target.value) });
        }}
      />
    </Field>
  );
  const date = (key: 'closeFrom' | 'closeTo', label: string) => (
    <Field label={label}>
      <input
        type="date"
        disabled={settings.closing !== undefined}
        value={settings[key] ?? ''}
        onChange={(e) => {
          change({ [key]: e.target.value });
        }}
      />
    </Field>
  );
  return (
    <SavedViews
      screen="deals"
      all="All deals"
      settings={settings}
      onChange={onChange}
      active={active}
      cleared={pipelineId === undefined ? {} : { pipelineId }}
      canClear={active > 0 || ownerId !== undefined || settings.label !== undefined}
      can={can}
    >
      <div className="form-grid">
        {amount('amountMin', 'Amount at least')}
        {amount('amountMax', 'Amount at most')}
        {date('closeFrom', 'Closing from')}
        {date('closeTo', 'Closing up to')}
        <Field label="Closing in">
          <select
            value={settings.closing ?? ''}
            onChange={(e) => {
              change({ closing: e.target.value, closeFrom: '', closeTo: '' });
            }}
          >
            <option value="">Any time</option>
            {Object.entries(DATE_RANGES).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Order">
          <select
            value={settings.sort ?? ''}
            onChange={(e) => {
              change({ sort: e.target.value });
            }}
          >
            <option value="">Oldest first</option>
            <option value="amount">Biggest first</option>
            <option value="close_date">Closing soonest first</option>
          </select>
        </Field>
      </div>
    </SavedViews>
  );
}

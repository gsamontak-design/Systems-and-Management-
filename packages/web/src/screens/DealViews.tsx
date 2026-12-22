import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, DATE_RANGES } from '../kit.js';
import { ErrorNote, Field, useAction, useLoad } from '../ui.js';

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

interface SavedView {
  id: string;
  name: string;
  settings: DealSettings;
  shared: boolean;
  canDelete: boolean;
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
  const views = useLoad<SavedView[]>('savedViews');
  const [picked, setPicked] = useState('');
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState(false);
  const { busy, error, run } = useAction();
  const view = views.data?.find((v) => v.id === picked);
  // Changing a filter leaves the view as it was saved, so it is no longer "the" view shown.
  const same = view !== undefined && sameSettings(view.settings, settings);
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
    <section className="card" aria-label="Views and filters">
      <div className="row">
        <select
          aria-label="Saved view"
          value={same ? picked : ''}
          onChange={(e) => {
            setPicked(e.target.value);
            onChange(views.data?.find((v) => v.id === e.target.value)?.settings ?? {});
          }}
        >
          <option value="">{active > 0 ? 'Your current filters' : 'All deals'}</option>
          {views.data?.map((v) => (
            <option key={v.id} value={v.id}>
              {v.shared ? `${v.name} (team)` : v.name}
            </option>
          ))}
        </select>
        {same && view.canDelete && can('deleteSavedView') ? (
          <ActionButton
            label="Delete view"
            confirm={`Delete the view “${view.name}”?`}
            run={() => call('deleteSavedView', { id: view.id })}
            done={views.reload}
          />
        ) : null}
        {active > 0 || ownerId !== undefined || settings.label !== undefined ? (
          <button
            type="button"
            className="link"
            onClick={() => {
              onChange(pipelineId === undefined ? {} : { pipelineId });
            }}
          >
            Clear filters
          </button>
        ) : null}
      </div>
      <details
        onToggle={(e) => {
          setOpen(e.currentTarget.open);
        }}
      >
        <summary>Filter and sort{active > 0 ? ` (${String(active)} on)` : ''}</summary>
        {open ? (
          <>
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
            {can('saveView') ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    const saved = await call<SavedView>('saveView', {
                      view: { screen: 'deals', name, settings, shared },
                    });
                    setPicked(saved.id);
                    setName('');
                    views.reload();
                  });
                }}
              >
                <input
                  aria-label="Call this view"
                  placeholder="Call this view…"
                  maxLength={60}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                  }}
                />
                <label className="check">
                  <input
                    type="checkbox"
                    checked={shared}
                    onChange={(e) => {
                      setShared(e.target.checked);
                    }}
                  />
                  Share with the team
                </label>
                <button type="submit" disabled={busy || name.trim() === ''}>
                  Save view
                </button>
              </form>
            ) : null}
          </>
        ) : null}
      </details>
      <ErrorNote error={error ?? views.error} />
    </section>
  );
}

const sameSettings = (a: DealSettings, b: DealSettings) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

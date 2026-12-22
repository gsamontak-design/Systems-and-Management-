import { useState, type ReactNode } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { ErrorNote, useAction, useLoad } from '../ui.js';

interface SavedView<S> {
  id: string;
  name: string;
  settings: S;
  shared: boolean;
  canDelete: boolean;
}

/** Filters for the list of one screen (the children), and the views saved from them. */
export function SavedViews<S extends object>({
  screen,
  all,
  settings,
  onChange,
  active,
  cleared,
  canClear,
  can,
  children,
}: {
  screen: 'deals' | 'tickets';
  /** What the list is called without any filter. */
  all: string;
  settings: S;
  onChange: (settings: S) => void;
  /** How many filters are on. */
  active: number;
  /** What is left after "Clear filters". */
  cleared: S;
  canClear: boolean;
  can: (op: string) => boolean;
  children: ReactNode;
}) {
  const views = useLoad<SavedView<S>[]>('savedViews', { screen });
  const [picked, setPicked] = useState('');
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState(false);
  const { busy, error, run } = useAction();
  const view = views.data?.find((v) => v.id === picked);
  // Changing a filter leaves the view as it was saved, so it is no longer "the" view shown.
  const same = view !== undefined && sameSettings(view.settings, settings);
  return (
    <section className="card" aria-label="Views and filters">
      <div className="row">
        <select
          aria-label="Saved view"
          value={same ? picked : ''}
          onChange={(e) => {
            setPicked(e.target.value);
            onChange(views.data?.find((v) => v.id === e.target.value)?.settings ?? ({} as S));
          }}
        >
          <option value="">{active > 0 ? 'Your current filters' : all}</option>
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
        {canClear ? (
          <button
            type="button"
            className="link"
            onClick={() => {
              onChange(cleared);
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
            {children}
            {can('saveView') ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    const saved = await call<SavedView<S>>('saveView', {
                      view: { screen, name, settings, shared },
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

const sameSettings = (a: object, b: object) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

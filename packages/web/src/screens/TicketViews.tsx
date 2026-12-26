import { say } from '../language.js';
import { useTeam } from '../owners.js';
import { Field, useLoad } from '../ui.js';
import { SavedViews } from './SavedViews.js';

type Can = (op: string) => boolean;

/** What the list of tickets shows (core's saved view settings for tickets). */
export interface TicketSettings {
  show?: string;
  priority?: string;
  who?: 'me' | 'nobody';
  typeId?: string;
  tag?: string;
  upset?: true;
}

/** A kind of ticket (core's TicketType). */
export interface TicketType {
  id: string;
  name: string;
  fields: { key: string; required: boolean }[];
  tickets: number;
}

export const TICKET_STATUS: Record<string, string> = {
  new: 'New',
  open: 'Open',
  pending: 'Waiting on customer',
  solved: 'Solved',
  closed: 'Closed',
};

/** The settings as the "tickets" operation asks for them; null until SAM knows who "me" is. */
export function useTicketQuery(s: TicketSettings): Record<string, unknown> | null {
  const team = useTeam();
  const me = team.members.find((m) => m.id === team.meId)?.name;
  if (s.who === 'me' && me === undefined) return null;
  return {
    limit: 200,
    ...(s.show === 'all'
      ? {}
      : { status: s.show === undefined ? ['new', 'open', 'pending'] : [s.show] }),
    ...(s.priority === undefined ? {} : { priority: s.priority }),
    ...(s.who === undefined ? {} : { assignee: s.who === 'me' ? me : null }),
    ...(s.typeId === undefined ? {} : { typeId: s.typeId }),
    ...(s.tag === undefined ? {} : { tag: s.tag }),
    ...(s.upset === undefined ? {} : { upset: true }),
  };
}

/** Filters for the list of tickets, and the views saved from them. */
export function TicketViews({
  settings,
  onChange,
  types,
  can,
}: {
  settings: TicketSettings;
  onChange: (settings: TicketSettings) => void;
  types: TicketType[];
  can: Can;
}) {
  // Taking "false" for "leave it out" keeps an unticked box out of the saved view.
  const change = (patch: Partial<Record<keyof TicketSettings, string | boolean>>) => {
    onChange(
      Object.fromEntries(
        Object.entries({ ...settings, ...patch }).filter(([, v]) => v !== '' && v !== false),
      ),
    );
  };
  const active = Object.keys(settings).length;
  const mood = useLoad<{ on: boolean }>(can('ticketMoodSetting') ? 'ticketMoodSetting' : null);
  return (
    <SavedViews
      screen="tickets"
      all="Waiting on us"
      settings={settings}
      onChange={onChange}
      active={active}
      cleared={{}}
      canClear={active > 0}
      can={can}
    >
      <div className="form-grid">
        <Field label="Only this priority">
          <select
            value={settings.priority ?? ''}
            onChange={(e) => {
              change({ priority: e.target.value });
            }}
          >
            <option value="">Any priority</option>
            {['urgent', 'high', 'normal', 'low'].map((p) => (
              <option key={p} value={p}>
                {say(p)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Handled by">
          <select
            value={settings.who ?? ''}
            onChange={(e) => {
              change({ who: e.target.value });
            }}
          >
            <option value="">Anyone</option>
            <option value="me">Whoever is looking (me)</option>
            <option value="nobody">Nobody yet</option>
          </select>
        </Field>
        {types.length === 0 ? null : (
          <Field label="Only this kind">
            <select
              value={settings.typeId ?? ''}
              onChange={(e) => {
                change({ typeId: e.target.value });
              }}
            >
              <option value="">Any kind</option>
              {types.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field label="With this label">
          <input
            value={settings.tag ?? ''}
            maxLength={50}
            onChange={(e) => {
              change({ tag: e.target.value });
            }}
          />
        </Field>
        {mood.data?.on === true ? (
          <label className="check">
            <input
              type="checkbox"
              checked={settings.upset === true}
              onChange={(e) => {
                change({ upset: e.target.checked });
              }}
            />
            Only customers who may be upset (the AI’s guess)
          </label>
        ) : null}
      </div>
    </SavedViews>
  );
}

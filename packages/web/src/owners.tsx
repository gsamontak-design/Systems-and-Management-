import { useLoad } from './ui.js';

/** The people who can own contacts, companies and deals, and which of them is signed in. */
export interface Team {
  members: { id: string; name: string; away?: boolean }[];
  meId: string | null;
}

export function useTeam(): Team {
  const team = useLoad<Team>('teamMembers');
  return team.data ?? { members: [], meId: null };
}

export function ownerName(team: Team, id: string | null): string {
  if (id === null) return '—';
  return team.members.find((m) => m.id === id)?.name ?? 'someone who left';
}

/** Choose who looks after a record; "" means nobody. */
export function OwnerSelect({
  team,
  value,
  onChange,
  label = 'Owner',
  nobody = 'No owner',
  disabled = false,
}: {
  team: Team;
  value: string | null;
  onChange: (id: string | null) => void;
  label?: string;
  /** What the empty choice is called. */
  nobody?: string;
  disabled?: boolean;
}) {
  return (
    <select
      aria-label={label}
      value={value ?? ''}
      disabled={disabled}
      onChange={(e) => {
        onChange(e.target.value === '' ? null : e.target.value);
      }}
    >
      <option value="">{nobody}</option>
      {value !== null && !team.members.some((m) => m.id === value) ? (
        <option value={value}>{ownerName(team, value)}</option>
      ) : null}
      {team.members.map((m) => (
        <option key={m.id} value={m.id}>
          {m.id === team.meId ? `${m.name} (me)` : m.name}
          {m.away === true ? ' (away)' : ''}
        </option>
      ))}
    </select>
  );
}

/** Show records by owner: anyone's, mine, nobody's or one person's. "" means anyone. */
export function OwnerFilter({
  team,
  value,
  onChange,
}: {
  team: Team;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <select
      aria-label="Owner"
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    >
      <option value="">Any owner</option>
      {team.meId === null ? null : <option value={team.meId}>Mine</option>}
      <option value="none">No owner</option>
      {team.members
        .filter((m) => m.id !== team.meId)
        .map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
    </select>
  );
}

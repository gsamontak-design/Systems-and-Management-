import { call, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Card, ErrorNote, useLoad } from '../ui.js';

interface Blocked {
  id: string;
  userName: string | null;
  start: string;
  end: string;
  note: string | null;
}

/** Times nobody can book, for me or for everyone. */
export function BlockedTimesCard({ can }: { can: (op: string) => boolean }) {
  const list = useLoad<Blocked[]>('blockedTimes');
  if (!can('blockTime')) return null;
  return (
    <Card title="Blocked times">
      <p className="muted">Customers can not book these times.</p>
      <ErrorNote error={list.error} />
      <ul className="plain">
        {list.data?.map((b) => (
          <li key={b.id} className="row">
            {when(b.start)} to {when(b.end)}
            <span className="muted">
              {[b.userName ?? 'everyone', b.note].filter((x) => x !== null).join(' · ')}
            </span>
            <ActionButton
              label="Open it again"
              run={() => call('unblockTime', { id: b.id })}
              done={list.reload}
            />
          </li>
        ))}
      </ul>
      <SpecForm
        key={list.data?.length ?? 0}
        specs={[
          { key: 'start', label: 'Blocked from', type: 'datetime', required: true },
          { key: 'end', label: 'Blocked until', type: 'datetime', required: true },
          { key: 'note', label: 'Why (only the team sees it)' },
          { key: 'all', label: 'For the whole business, not only me', type: 'checkbox' },
        ]}
        submit="Block this time"
        onSubmit={async ({ all, ...time }) => {
          await call('blockTime', { time: { ...time, ...(all === true ? { userId: null } : {}) } });
          list.reload();
        }}
      />
    </Card>
  );
}

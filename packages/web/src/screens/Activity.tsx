import { useState } from 'react';
import { when } from '../api.js';
import { Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';

interface Entry {
  id: string;
  at: string;
  actorKind: string;
  actorName: string | null;
  action: string;
  summary: string;
}

/** Everything that changed, who did it, and when. It can't be edited or deleted. */
export function Activity() {
  const [kind, setKind] = useState('');
  const log = useLoad<{ items: Entry[] }>('activity', {
    limit: 200,
    ...(kind === '' ? {} : { actorKind: kind }),
  });
  return (
    <>
      <Header title="Activity">
        <select
          aria-label="Who"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
          }}
        >
          <option value="">Everyone</option>
          <option value="user">People</option>
          <option value="assistant">SAM’s AI</option>
          <option value="mcp">Claude or Codex</option>
          <option value="workflow">Automations</option>
          <option value="api">Website and apps</option>
          <option value="system">SAM itself</option>
        </select>
      </Header>
      <ErrorNote error={log.error} />
      {log.data === null ? (
        log.error === null ? (
          <Loading what="activity" />
        ) : null
      ) : log.data.items.length === 0 ? (
        <Empty>Nothing yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {log.data.items.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{when(e.at)}</td>
                <td>{e.actorName ?? e.actorKind}</td>
                <td>{e.summary}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

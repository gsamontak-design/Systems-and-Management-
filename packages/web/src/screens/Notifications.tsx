import { useEffect } from 'react';
import { call, when } from '../api.js';
import { Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';

export interface NotificationList {
  newCount: number;
  items: {
    id: string;
    type: string;
    text: string;
    contactId: string | null;
    at: string;
    isNew: boolean;
  }[];
}

/** What the team should hear about: new enquiries, replies, wins, late tickets... */
export function Notifications({ onSeen }: { onSeen: () => void }) {
  const list = useLoad<NotificationList>('notifications', { limit: 100 });
  const loaded = list.data !== null;
  useEffect(() => {
    // Once shown, they are no longer new (they stay marked on this page until it reloads).
    if (loaded) void call('seenNotifications').then(onSeen);
  }, [loaded, onSeen]);
  return (
    <>
      <Header title="Notifications" />
      <ErrorNote error={list.error} />
      {list.data === null ? (
        list.error === null ? (
          <Loading what="notifications" />
        ) : null
      ) : list.data.items.length === 0 ? (
        <Empty>Nothing yet. New enquiries, replies, wins and late tickets show up here.</Empty>
      ) : (
        <ul className="list notifications" aria-label="Notifications">
          {list.data.items.map((n) => (
            <li key={n.id} className={n.isNew ? 'new' : undefined}>
              {n.isNew ? <span className="dot" role="img" aria-label="new" /> : null}
              {n.contactId === null ? (
                <span>{n.text}</span>
              ) : (
                <a href={`#/contacts/${n.contactId}`}>{n.text}</a>
              )}{' '}
              <span className="muted small">{when(n.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

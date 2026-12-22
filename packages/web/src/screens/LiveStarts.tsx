import { useState } from 'react';
import { call, when } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

interface Inbox {
  connected: boolean;
  channels: { id: string; name: string; checkedAt: string | null; problem: string | null }[];
}

/** Discord channels whose messages start automations. */
export function DiscordInboxCard() {
  const inbox = useLoad<Inbox>('discordInbox');
  const [token, setToken] = useState('');
  const [channel, setChannel] = useState('');
  const action = useAction();
  if (inbox.data === null) return <ErrorNote error={inbox.error} />;
  const { connected, channels } = inbox.data;
  return (
    <Card title="Discord messages that start automations">
      <p className="muted">
        SAM reads the channels you choose with your own bot, about once a minute, and only what is
        written from now on. Everyone who writes there is added to your contacts by their Discord
        name, so tell people in the channel. Start an automation with “When discord message”.
      </p>
      {connected ? (
        <>
          <ul className="plain">
            {channels.map((c) => (
              <li key={c.id}>
                <div className="row spread">
                  <span>
                    <strong>#{c.name}</strong>{' '}
                    <span className="muted small">
                      {c.checkedAt === null ? 'not read yet' : `last read ${when(c.checkedAt)}`}
                    </span>
                  </span>
                  <ActionButton
                    label={`Stop reading #${c.name}`}
                    run={() => call('removeDiscordChannel', { id: c.id })}
                    done={inbox.reload}
                  />
                </div>
                {c.problem === null ? null : <p className="error small">{c.problem}.</p>}
              </li>
            ))}
          </ul>
          <form
            className="form-grid"
            onSubmit={(e) => {
              e.preventDefault();
              void action
                .run(() => call('addDiscordChannel', { channel }))
                .then((ok) => {
                  if (ok) setChannel('');
                  inbox.reload();
                });
            }}
          >
            <Field label="Link of a Discord channel">
              <input
                required
                placeholder="https://discord.com/channels/…"
                value={channel}
                onChange={(e) => {
                  setChannel(e.target.value);
                }}
              />
            </Field>
            <div className="row">
              <button type="submit" className="primary" disabled={action.busy}>
                Read this channel
              </button>
              <ActionButton
                label="Disconnect the Discord bot"
                confirm="Disconnect the bot and stop reading its channels?"
                run={() => call('removeDiscordBot')}
                done={inbox.reload}
              />
            </div>
          </form>
        </>
      ) : (
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            void action
              .run(() => call('saveDiscordBot', { token }))
              .then((ok) => {
                if (ok) setToken('');
                inbox.reload();
              });
          }}
        >
          <p className="muted small">
            In the Discord developer portal, make an application with a bot, switch on “Message
            Content Intent”, and invite the bot to your server with “View Channel” and “Read Message
            History”. Then paste its token here. It stays on this computer.
          </p>
          <Field label="Token of your Discord bot">
            <input
              required
              type="password"
              autoComplete="new-password"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
              }}
            />
          </Field>
          <div className="row">
            <button type="submit" className="primary" disabled={action.busy}>
              Connect the Discord bot
            </button>
          </div>
        </form>
      )}
      <ErrorNote error={action.error} />
    </Card>
  );
}

interface Link {
  id: string;
  name: string;
  address: string;
  perMinute: number;
  active: boolean;
  connected: boolean;
  used: number;
  nobody: number;
  dropped: number;
  lastMessageAt: string | null;
  problem: string | null;
}

const LINK_FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Name of the link', required: true, placeholder: 'Shop orders' },
  {
    key: 'secretUrl',
    label: 'Live address (starts with wss://)',
    required: true,
    placeholder: 'wss://live.example.com/orders',
  },
  {
    key: 'emailField',
    label: 'Where the email address is in each message',
    required: true,
    placeholder: 'customer.email',
  },
  { key: 'perMinute', label: 'Messages to use a minute, at most (1 to 60)', type: 'number' },
  {
    key: 'authorization',
    label: 'Key for the “Authorization” header, if the app wants one',
    type: 'password',
  },
  {
    key: 'firstMessage',
    label: 'What to send first, if the app wants that',
    type: 'textarea',
    wide: true,
  },
];

/** Connections that stay open while another app pushes messages. */
export function LiveLinksCard() {
  const links = useLoad<Link[]>('liveLinks');
  const [adding, setAdding] = useState(false);
  if (links.data === null) return <ErrorNote error={links.error} />;
  return (
    <Card title="Live links">
      <p className="muted">
        For apps that send messages all the time over a live (WebSocket) connection. SAM connects to
        them; nothing on this computer is opened. The person is found by the email address in the
        message, or added. Start an automation with “When live message”.
      </p>
      {links.data.map((l) => (
        <div className="connection" key={l.id}>
          <div className="row spread">
            <strong>{l.name}</strong>
            <Badge tone={l.connected ? 'good' : l.active && l.problem !== null ? 'bad' : 'plain'}>
              {l.connected ? 'Connected' : l.active ? 'Connecting' : 'Off'}
            </Badge>
          </div>
          <p className="muted small">
            {l.address} · {l.used} used, {l.nobody} without a usable email address, {l.dropped} left
            out because there were more than {l.perMinute} in a minute
            {l.lastMessageAt === null ? '' : ` · last message ${when(l.lastMessageAt)}`}
          </p>
          {l.problem === null || !l.active ? null : (
            <p className="error small">{l.problem}. SAM tries again by itself.</p>
          )}
          <div className="row">
            <ActionButton
              label={`Turn ${l.active ? 'off' : 'on'} ${l.name}`}
              run={() => call('switchLiveLink', { id: l.id, on: !l.active })}
              done={links.reload}
            />
            <ActionButton
              label={`Remove ${l.name}`}
              confirm={`Remove the live link “${l.name}”?`}
              run={() => call('removeLiveLink', { id: l.id })}
              done={links.reload}
            />
          </div>
        </div>
      ))}
      {adding ? (
        <SpecForm
          specs={LINK_FIELDS}
          initial={{ perMinute: '10' }}
          submit="Save live link"
          onCancel={() => {
            setAdding(false);
          }}
          onSubmit={async (link) => {
            await call('addLiveLink', { link });
            setAdding(false);
            links.reload();
          }}
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setAdding(true);
          }}
        >
          Add a live link
        </button>
      )}
    </Card>
  );
}

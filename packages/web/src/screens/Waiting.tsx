import { call, when } from '../api.js';
import { ActionButton, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { SupportTabs } from './Service.js';
import { formatWait } from './waitWords.js';

const CHANNELS: Record<string, string> = {
  email: 'Email',
  sms: 'Text',
  whatsapp: 'WhatsApp',
  facebook: 'Facebook',
  instagram: 'Instagram',
  telegram: 'Telegram',
  chat: 'Website chat',
  ticket: 'Ticket',
  call: 'Missed call',
};

/** shortcut: only the longest waits show, which move up as they are answered. */
const MOST = 200;

interface Waits {
  waiting: {
    path: string;
    channel: string;
    name: string;
    since: string;
    waitedMinutes: number;
    preview: string;
  }[];
  answers: {
    days: number;
    channels: { channel: string; answered: number; averageMinutes: number }[];
  };
  alertAfter: number | null;
}

/** Everybody without an answer, across all channels, the longest wait first. */
export function WhoWaits({ can }: { can: (op: string) => boolean }) {
  const all = useLoad<Waits>('whoWaits');
  const d = all.data;
  const late = (minutes: number) => d?.alertAfter != null && minutes >= d.alertAfter;
  return (
    <>
      <Header title="Who still waits">
        <button type="button" onClick={all.reload}>
          Look again
        </button>
      </Header>
      <SupportTabs current="waiting" can={can} />
      <ErrorNote error={all.error} />
      {d === null ? (
        <Loading what="who waits" />
      ) : (
        <>
          {d.waiting.length === 0 ? (
            <Empty>Everybody has an answer.</Empty>
          ) : (
            <ol className="list" aria-label="Waiting for an answer">
              {d.waiting.slice(0, MOST).map((w) => (
                <li key={`${w.path} ${w.since}`}>
                  <a href={`#/${w.path}`}>{w.name}</a>{' '}
                  <Badge tone={late(w.waitedMinutes) ? 'bad' : 'plain'}>
                    {formatWait(w.waitedMinutes)}
                  </Badge>
                  <div className="muted small">
                    {CHANNELS[w.channel] ?? w.channel}, since {when(w.since)}
                  </div>
                  <div className="small">{w.preview}</div>
                </li>
              ))}
            </ol>
          )}
          {d.waiting.length <= MOST ? null : (
            <p className="muted">
              These are the {String(MOST)} who wait longest. {String(d.waiting.length - MOST)} more
              come after them.
            </p>
          )}
          <Card title={`Time to the first answer, last ${String(d.answers.days)} days`}>
            {d.answers.channels.length === 0 ? (
              <p className="muted">No answers yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Where</th>
                    <th>Answered</th>
                    <th>On average</th>
                  </tr>
                </thead>
                <tbody>
                  {d.answers.channels.map((c) => (
                    <tr key={c.channel}>
                      <td>{CHANNELS[c.channel] ?? c.channel}</td>
                      <td>{c.answered}</td>
                      <td>{formatWait(c.averageMinutes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          {can('setWaitingAlert') ? (
            <Card title="Tell the team when someone waits too long">
              <SpecForm
                key={String(d.alertAfter)}
                specs={[
                  {
                    key: 'minutes',
                    label: 'Minutes without an answer',
                    type: 'number',
                    required: true,
                  },
                ]}
                initial={{ minutes: String(d.alertAfter ?? 60) }}
                submit={d.alertAfter === null ? 'Switch the alert on' : 'Save'}
                onSubmit={async (v) => {
                  await call('setWaitingAlert', v);
                  all.reload();
                }}
              />
              {d.alertAfter === null ? null : (
                <ActionButton
                  label="Switch the alert off"
                  run={() => call('setWaitingAlert', { minutes: null })}
                  done={all.reload}
                />
              )}
            </Card>
          ) : null}
        </>
      )}
    </>
  );
}

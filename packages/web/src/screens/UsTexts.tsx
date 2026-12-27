import { call } from '../api.js';
import { ActionButton, CopyBox, SpecForm } from '../kit.js';
import { Badge, Card, ErrorNote, useLoad } from '../ui.js';

/** server's usTexts. */
interface UsTexts {
  connected: boolean;
  facts: { legalName: string; website: string; what: string; agree: string } | null;
  answers: { label: string; text: string }[];
  people: number;
  last: { state: 'ready' | 'waiting' | 'missing' | 'unknown' | 'not-needed'; says: string } | null;
}

/** Before someone texts people in the US without being registered. */
export function UsTextsNote() {
  const { data } = useLoad<UsTexts>('usTexts');
  if (!data?.connected || data.people === 0 || data.last?.state === 'ready') return null;
  return (
    <p role="alert">
      {data.people === 1 ? 'One person has' : `${String(data.people)} people have`} a US or Canadian
      number. Phone companies there block texts from a business that is not registered.{' '}
      <a href="#/settings">Settings</a> has the steps, under “Texting people in the US”.
    </p>
  );
}

const SITE = 'https://console.twilio.com';

/** Explains the registration US phone companies ask for, and writes the answers to copy. */
export function UsTextsCard() {
  const { data, error, reload } = useLoad<UsTexts>('usTexts');
  if (error !== null) return <ErrorNote error={error} />;
  if (data === null) return null;
  const { last } = data;
  return (
    <Card title="Texting people in the US">
      <p className="muted">
        US phone companies block texts from a business that has not told them who it is and what it
        sends. You register once, at Twilio; it costs a few dollars, and approval can take some
        weeks. If you never text US numbers, you can skip this.
      </p>
      {last === null ? null : (
        <p>
          <Badge
            tone={last.state === 'ready' ? 'good' : last.state === 'missing' ? 'bad' : 'plain'}
          >
            {last.state === 'ready' ? 'Ready' : last.state === 'waiting' ? 'Waiting' : 'Not ready'}
          </Badge>{' '}
          {last.says}
        </p>
      )}
      <ActionButton label="Check with Twilio" run={() => call('checkUsTexts')} done={reload} />
      <details open={data.facts !== null && last?.state !== 'ready'}>
        <summary>Get the answers for the form</summary>
        <SpecForm
          specs={[
            {
              key: 'legalName',
              label: 'Name of the business, as on its tax papers',
              required: true,
            },
            {
              key: 'website',
              label: 'Website, starting with https://',
              required: true,
              placeholder: 'https://',
            },
            {
              key: 'what',
              label: 'What you text',
              type: 'select',
              required: true,
              options: [
                { value: 'reminders', label: 'Reminders of appointments' },
                { value: 'answers', label: 'Answers to customers' },
                { value: 'offers', label: 'Offers and news' },
                { value: 'mixed', label: 'All of these' },
              ],
            },
            {
              key: 'agree',
              label: 'How do people agree to get texts?',
              type: 'textarea',
              required: true,
              placeholder:
                'Customers tick a box on our booking page, https://…, to get reminders by text.',
            },
          ]}
          initial={{ what: 'reminders', ...data.facts }}
          submit="Write the answers"
          onSubmit={async (facts) => {
            await call('saveUsTextFacts', { facts });
            reload();
          }}
        />
        {data.answers.length === 0 ? null : (
          <>
            <p>
              Open <a href={SITE}>Twilio</a>, look for “Regulatory Compliance”, and copy these into
              its form. It also asks for your tax number; type that only there.
            </p>
            {data.answers.map((a) => (
              <CopyBox key={a.label} label={a.label} value={a.text} />
            ))}
          </>
        )}
      </details>
    </Card>
  );
}

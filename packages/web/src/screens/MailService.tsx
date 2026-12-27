import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec } from '../kit.js';
import { Card, Field, useLoad } from '../ui.js';
import type { Mailbox } from './Mailboxes.js';

const REGIONS: [string, string][] = [
  ['us-east-1', 'US East (N. Virginia)'],
  ['us-east-2', 'US East (Ohio)'],
  ['us-west-1', 'US West (N. California)'],
  ['us-west-2', 'US West (Oregon)'],
  ['ca-central-1', 'Canada (Central)'],
  ['eu-west-1', 'Europe (Ireland)'],
  ['eu-west-2', 'Europe (London)'],
  ['eu-west-3', 'Europe (Paris)'],
  ['eu-central-1', 'Europe (Frankfurt)'],
  ['eu-north-1', 'Europe (Stockholm)'],
  ['eu-south-1', 'Europe (Milan)'],
  ['ap-south-1', 'Asia Pacific (Mumbai)'],
  ['ap-southeast-1', 'Asia Pacific (Singapore)'],
  ['ap-southeast-2', 'Asia Pacific (Sydney)'],
  ['ap-northeast-1', 'Asia Pacific (Tokyo)'],
  ['sa-east-1', 'South America (São Paulo)'],
];
const FROM: FieldSpec = {
  key: 'from',
  label: 'Address customers see',
  type: 'email',
  required: true,
};
const SPECS: Record<string, FieldSpec[]> = {
  ses: [
    FROM,
    {
      key: 'region',
      label: 'Region, as at the top of your Amazon page',
      type: 'select',
      required: true,
      options: REGIONS.map(([value, label]) => ({ value, label })),
    },
    { key: 'user', label: 'SMTP user name', required: true },
    { key: 'password', label: 'SMTP password', type: 'password', required: true },
  ],
  postmark: [
    FROM,
    { key: 'password', label: 'Server API token', type: 'password', required: true },
  ],
};

/** Marketing email through a mail service, for lists that are too big for a normal mailbox. */
export function MailServiceCard({ boxes, reload }: { boxes: Mailbox[]; reload: () => void }) {
  const now = useLoad<{ mailboxId: string; limit: number | null } | null>('bulkMailbox');
  const [service, setService] = useState('');
  const box = boxes.find((b) => b.id === now.data?.mailboxId);
  const main = boxes.find((b) => b.isDefault)?.email ?? '';
  const done = () => {
    setService('');
    now.reload();
    reload();
  };
  return (
    <Card title="Send to big lists">
      <p className="muted">
        A normal mailbox is not made for big lists: Gmail, for one, stops at about 500 emails a day.
        With a mail service, marketing emails go through the service and everything else stays in
        your own mailbox. Answers still come to your mailbox.
      </p>
      {now.data === null || box === undefined ? null : (
        <>
          <p>
            Marketing emails go through <strong>{box.name}</strong>, from {box.email}.{' '}
            {now.data.limit === null
              ? 'It is warmed up and sends at full speed.'
              : `It is new, so SAM sends up to ${String(now.data.limit)} an hour today and twice as many each day. That keeps you out of the spam folder.`}
          </p>
          <ActionButton
            label="Stop using it"
            confirm="Send marketing email from your normal mailbox again?"
            run={() => call('removeMailbox', { id: box.id })}
            done={done}
          />
        </>
      )}
      <Field label={box === undefined ? 'Which service' : 'Change the service or its password'}>
        <select
          value={service}
          onChange={(e) => {
            setService(e.target.value);
          }}
        >
          <option value="">Choose one to set it up</option>
          <option value="ses">Amazon SES: about $0.10 for 1,000 emails, more steps</option>
          <option value="postmark">Postmark: from about $15 a month, easier</option>
        </select>
      </Field>
      {service === '' ? null : (
        <>
          <ol>
            {service === 'ses' ? (
              <>
                <li>Open Amazon SES and pick the region closest to you.</li>
                <li>
                  Under “Identities”, add your web address and put the lines it shows into your web
                  address settings.
                </li>
                <li>Ask for “production access”. Amazon answers within a day or so.</li>
                <li>Under “SMTP settings”, create SMTP credentials and copy them here.</li>
              </>
            ) : (
              <>
                <li>Make a server in Postmark; it comes with a stream for broadcasts.</li>
                <li>
                  Under “Sender Signatures”, add your web address and put the lines it shows into
                  your web address settings.
                </li>
                <li>Ask Postmark to approve your account.</li>
                <li>Copy the server’s “API token” here.</li>
              </>
            )}
          </ol>
          <SpecForm
            key={service}
            specs={SPECS[service] ?? []}
            initial={{ from: box?.email ?? main }}
            submit="Connect"
            onCancel={() => {
              setService('');
            }}
            onSubmit={async (v) => {
              await call('addMailService', { service: { service, ...v } });
              done();
            }}
          />
        </>
      )}
    </Card>
  );
}

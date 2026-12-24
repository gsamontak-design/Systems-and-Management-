import { useState } from 'react';
import { call, saveFile, type OutgoingWebhook, type WebhookDelivery } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { n8nWorkflow } from '../n8nFile.js';
import { Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

type Program = 'n8n' | 'Make' | 'Zapier';
interface EasyHook {
  id: string;
  name: string;
  eventType: string;
  easyHeader: string | null;
  disabledAt: string | null;
}

/** The free ways first. */
const PROGRAMS: Record<Program, { cost: string; out: string[]; into: string[] }> = {
  n8n: {
    cost: 'n8n can run on a computer of your own, or in its paid cloud. Its website says what each costs. The ready-made file below saves you most of the steps.',
    out: [
      'Download the ready-made file below. In n8n, make a new workflow, open the menu with the three dots, choose “Import JSON” and pick the file.',
      'Open “News from SAM” and copy its Test URL. Paste it here, tick the news you want, and save.',
      'In n8n, press the button that listens for a test. Then press “Send a test” here.',
      'It works? Press “Take it out” here, save again with the Production URL from n8n, and switch the workflow on in n8n.',
    ],
    into: [
      'In the same workflow, open “Send a person to SAM”.',
      'Paste the address below into URL, and the key into the value of the header X-SAM-Signature.',
      'Press the button that runs this step. Ann Lee appears under Contacts; delete her afterwards.',
      'Put your own step in place of “Try it”, and your own boxes in place of the example.',
    ],
  },
  Make: {
    cost: 'Make has a free plan with 1,000 credits a month and 2 active scenarios. Its price page doesn’t say if webhooks are in it, so try that first.',
    out: [
      'In Make, make a new scenario and add “Webhooks”, then “Custom webhook”. Give it a name and save.',
      'Copy the address Make shows. Paste it here, tick the news you want, and save.',
      'While Make waits for data, press “Send a test” here. Make then knows every box SAM sends.',
      'Add what should happen next in Make, and switch the scenario on.',
    ],
    into: [
      'In your scenario, add “HTTP”, then “Make a request”.',
      'Paste the address below into URL, and choose the method POST.',
      'Add a header: paste its name and its value from below.',
      'Choose JSON as the kind of body, paste the example, and put your own boxes in place of the example words.',
      'Run it once. The person appears under Contacts.',
    ],
  },
  Zapier: {
    cost: 'You need a paid Zapier plan for this: its step “Webhooks by Zapier” is not in the free one. n8n and Make can do the same.',
    out: [
      'In Zapier, make a new Zap. As its trigger choose “Webhooks by Zapier”, then “Catch Hook”.',
      'Copy the address Zapier shows. Paste it here, tick the news you want, and save.',
      'Press “Send a test” here, then test the trigger in Zapier.',
      'Add what should happen next in Zapier, and publish the Zap.',
    ],
    into: [
      'In your Zap, add the step “Webhooks by Zapier” and choose “POST”.',
      'Paste the address below into URL, and choose JSON as the payload type.',
      'Under Data, add a line for each box: email, first_name, last_name, phone, and any other you like.',
      'Under Headers, add one line: paste its name and its value from below.',
      'Test the step. The person appears under Contacts.',
    ],
  },
};

const NEWS: [string, string][] = [
  ['contact.created', 'A new contact'],
  ['form.submitted', 'A form was filled in'],
  ['booking.created', 'A new booking'],
  ['deal.created', 'A new deal'],
  ['deal.won', 'A deal was won'],
  ['deal.lost', 'A deal was lost'],
  ['invoice.paid', 'An invoice was paid'],
  ['ticket.created', 'A new ticket'],
];

const SENT = JSON.stringify(
  {
    event: { type: 'deal.won', occurredAt: '2026-12-10T09:30:00.000Z', properties: {} },
    contact: { email: 'ann@example.com', firstName: 'Ann', lastName: 'Lee' },
  },
  null,
  2,
);
const TAKEN = JSON.stringify(
  { email: 'ann@example.com', first_name: 'Ann', last_name: 'Lee', phone: '', plan: 'Gold' },
  null,
  2,
);

function Example({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <details>
      <summary>{label}</summary>
      <pre className="code">{text}</pre>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy the example'}
      </button>
    </details>
  );
}

function Steps({ list }: { list: string[] }) {
  return (
    <ol className="guide-steps">
      {list.map((s) => (
        <li key={s}>{s}</li>
      ))}
    </ol>
  );
}

/** News out: pick it, paste the program's address, save, send a test. */
function NewsOut({ program }: { program: Program }) {
  const hooks = useLoad<OutgoingWebhook[]>('outgoingWebhooks');
  const [events, setEvents] = useState<string[]>([]);
  const [url, setUrl] = useState('');
  const [arrived, setArrived] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  // Its name says which program it is for, as this screen made it.
  const mine = (hooks.data ?? []).filter((h) => h.name.startsWith(program));
  return (
    <Card title={`From SAM to ${program}`}>
      <Steps list={PROGRAMS[program].out} />
      {mine.map((h) => (
        <div className="connection" key={h.id}>
          <p>
            <strong>
              {h.events.map((e) => NEWS.find(([type]) => type === e)?.[1] ?? e).join(', ')}
            </strong>{' '}
            <span className="muted">goes to {new URL(h.url).hostname}</span>
          </p>
          <div className="row">
            <ActionButton
              label="Send a test"
              run={async () => {
                setArrived(null);
                const d = await call<WebhookDelivery>('testOutgoingWebhook', { id: h.id });
                if (d.status !== 'sent')
                  throw new Error(`The test didn’t arrive: ${d.error ?? 'no answer'}`);
                setArrived(h.id);
              }}
            />
            <ActionButton
              label="Take it out"
              confirm={`Stop sending this news to ${program}?`}
              run={() => call('deleteOutgoingWebhook', { id: h.id })}
              done={hooks.reload}
            />
          </div>
          {arrived === h.id ? <p role="status">{program} got the test. Look at it there.</p> : null}
        </div>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            call('createOutgoingWebhook', { hook: { name: `${program} (news)`, url, events } }),
          ).then((ok) => {
            if (!ok) return;
            setUrl('');
            setEvents([]);
            hooks.reload();
          });
        }}
      >
        <fieldset>
          <legend>Tell {program} about</legend>
          <div className="row">
            {NEWS.map(([type, label]) => (
              <label className="check" key={type}>
                <input
                  type="checkbox"
                  checked={events.includes(type)}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setEvents((old) => (on ? [...old, type] : old.filter((t) => t !== type)));
                  }}
                />{' '}
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label={`Address from ${program}`}>
          <input
            type="url"
            required
            placeholder="https://"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
            }}
          />
        </Field>
        <button type="submit" className="primary" disabled={busy || events.length === 0}>
          Save
        </button>
      </form>
      <ErrorNote error={error ?? hooks.error} />
      <Example label="See what SAM sends" text={SENT} />
      <p className="muted small">
        SAM sends only to addresses on the internet that start with https://, never to a program on
        your own network. For other news, see <a href="#/settings">Outgoing webhooks</a>.
      </p>
    </Card>
  );
}

/** People in: one button makes the address and key the program needs. */
function PeopleIn({ program }: { program: Program }) {
  const list = useLoad<{ hooks: EasyHook[]; relayAddress: string | null }>('inboundWebhooks');
  if (list.data === null)
    return list.error === null ? <Loading what="addresses" /> : <ErrorNote error={list.error} />;
  const relay = list.data.relayAddress;
  const mine = list.data.hooks.filter(
    (h) => h.easyHeader !== null && h.disabledAt === null && h.name.startsWith(program),
  );
  const address = (h: EasyHook) => `${relay ?? window.location.origin}/hooks/${h.id}`;
  const first = mine[0];
  return (
    <Card title={`From ${program} to SAM`}>
      {relay === null ? (
        <p className="notice">
          {program} can’t reach SAM yet: this computer is closed to the internet. Connect your
          website under <a href="#/settings">Settings</a> first. It takes what arrives and hands it
          to SAM, also while this computer sleeps.
          {program === 'n8n'
            ? ' If n8n runs on this computer, you don’t need that: the address below works for it now.'
            : ''}
        </p>
      ) : (
        <p>Your website connection takes what {program} sends and hands it to SAM.</p>
      )}
      <Steps list={PROGRAMS[program].into} />
      {mine.map((h) => (
        <div className="connection" key={h.id}>
          <CopyBox label="Address of SAM" value={address(h)} />
          <CopyBox label="Name of the header" value="X-SAM-Signature" />
          <CopyBox label="Value of the header (the key)" value={h.easyHeader ?? ''} />
          <p className="muted small">
            Keep the key to yourself: whoever has it can add people to SAM, but can’t read anything.
            In an automation, this news is called <code>{h.eventType}</code>.
          </p>
          <ActionButton
            label="Turn off this address"
            confirm={`Turn off this address? What ${program} sends to it is then refused.`}
            run={() => call('setInboundWebhookDisabled', { id: h.id, disabled: true })}
            done={list.reload}
          />
        </div>
      ))}
      <div className="row">
        {first === undefined ? (
          <ActionButton
            label="Make the address and key"
            run={() =>
              call('createInboundWebhook', {
                hook: {
                  name: `${program} (people)`,
                  eventType: `${program.toLowerCase()}.received`,
                  easy: true,
                },
              })
            }
            done={list.reload}
          />
        ) : null}
        {program === 'n8n' ? (
          <button
            type="button"
            onClick={() => {
              saveFile(
                'SAM-and-n8n.json',
                n8nWorkflow(first === undefined ? null : address(first)),
                'application/json',
              );
            }}
          >
            Download the n8n file
          </button>
        ) : null}
      </div>
      {program === 'n8n' ? (
        <p className="muted small">The file holds no key. You paste the key in n8n yourself.</p>
      ) : null}
      <Example label="See an example to paste" text={TAKEN} />
      <p className="muted small">
        The email is the only box SAM must have. Known people are found by it, new ones are added.
        Every other box is kept with the news.
      </p>
    </Card>
  );
}

/** Zapier, Make and n8n, step by step, with everything to copy in one place. */
export function OtherPrograms({ can }: { can: (op: string) => boolean }) {
  const [program, setProgram] = useState<Program>('n8n');
  return (
    <>
      <Header title="Zapier, Make and n8n" />
      <SettingsTabs current="other-programs" can={can} />
      <Card title="Which program do you use?">
        <p className="muted">
          These programs join apps together. With them SAM works with apps it has no connection of
          its own for.
        </p>
        <Field label="Program">
          <select
            value={program}
            onChange={(e) => {
              setProgram(e.target.value as Program);
            }}
          >
            {Object.keys(PROGRAMS).map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </Field>
        <p>{PROGRAMS[program].cost}</p>
        <p className="muted small">
          The steps follow the makers’ own help pages of December 2026. Names of buttons there can
          change.
        </p>
      </Card>
      <NewsOut key={`out-${program}`} program={program} />
      <PeopleIn key={`in-${program}`} program={program} />
    </>
  );
}

import { useState } from 'react';
import { call, downloadFrom, when } from '../api.js';
import { ActionButton, CopyBox } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';

interface AddonKey {
  id: string;
  userName: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function BrowserAddon({ can }: { can: (op: string) => boolean }) {
  const list = useLoad<AddonKey[]>('addonKeys');
  const [name, setName] = useState('Chrome');
  const [code, setCode] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <>
      <Header title="Browser add-on" />
      {can('connectables') ? <SettingsTabs current="browser-add-on" can={can} /> : null}
      <Card title="Save people from any page">
        <p>
          You look at an email or a website, press the add-on’s button, check the name and address
          it found, and save the person to SAM.
        </p>
        <ul className="muted">
          <li>It reads a page only when you press its button.</li>
          <li>
            It talks only to the SAM on this computer, and it can do one thing: save a person.
          </li>
          <li>Nobody you save is signed up for marketing emails.</li>
        </ul>
      </Card>
      <Card title="1. Put it in your browser">
        <p>
          The add-on is not in a store, so you load it by hand. It works in Chrome, Edge and Brave.
        </p>
        <ActionButton
          label="Download the add-on"
          primary
          run={() => downloadFrom('addonFiles', {}, 'save-to-sam.zip')}
        />
        <ol>
          <li>Open the downloaded file, and keep the folder “save-to-sam” where it can stay.</li>
          <li>In your browser, go to the address chrome://extensions.</li>
          <li>Turn on “Developer mode”.</li>
          <li>Press “Load unpacked” and choose the folder “save-to-sam”.</li>
        </ol>
      </Card>
      {can('makeAddonKey') ? (
        <Card title="2. Connect it">
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const { key } = await call<{ key: string }>('makeAddonKey', { name });
                setCode(`${window.location.port}.${key}`);
                list.reload();
              });
            }}
          >
            <Field label="Which browser is it?">
              <input
                required
                maxLength={100}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                }}
              />
            </Field>
            <button type="submit" disabled={busy}>
              Make a code
            </button>
          </form>
          <ErrorNote error={error} />
          {code === null ? null : (
            <div role="status">
              <p>
                Press the add-on’s button in your browser and paste this code. SAM shows it only
                now, and only the first add-on that uses it can keep using it.
              </p>
              <CopyBox label="Code for the add-on" value={code} />
            </div>
          )}
        </Card>
      ) : (
        <Card title="2. Connect it">
          <p>Do this at SAM’s own computer: the add-on only works there.</p>
        </Card>
      )}
      <Card title="Browsers that can save people">
        <ErrorNote error={list.error} />
        {list.data === null || list.data.length === 0 ? (
          <Empty>None yet.</Empty>
        ) : (
          <ul className="list">
            {list.data.map((k) => (
              <li key={k.id} className="row between">
                <span>
                  {k.name}, for {k.userName}.{' '}
                  {k.lastUsedAt === null ? 'Not used yet.' : `Last used ${when(k.lastUsedAt)}.`}
                </span>
                {can('stopAddonKey') ? (
                  <ActionButton
                    label={`Stop ${k.name}`}
                    run={() => call('stopAddonKey', { id: k.id })}
                    done={list.reload}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

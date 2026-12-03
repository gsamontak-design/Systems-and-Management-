import { useEffect, useState } from 'react';
import { call } from '../api.js';
import { Connections, LocalAi } from './Connections.js';
import { RelayCard, SettingsTabs } from './Admin.js';
import { Card, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';

interface SettingsData {
  businessName?: string;
  fromName?: string;
  fromEmail?: string;
  replyTo?: string;
  postalAddress?: string;
  publicBaseUrl?: string;
  timezone?: string;
  defaultCurrency?: string;
  emailsPerHour?: number;
  [key: string]: unknown;
}

const TEXT_FIELDS: { key: keyof SettingsData; label: string; type?: string; hint?: string }[] = [
  { key: 'businessName', label: 'Business name' },
  { key: 'fromName', label: 'Emails come from (name)' },
  { key: 'fromEmail', label: 'Emails come from (address)', type: 'email' },
  { key: 'replyTo', label: 'Replies go to (optional)', type: 'email' },
  { key: 'postalAddress', label: 'Postal address (the law asks for it in marketing emails)' },
  { key: 'timezone', label: 'Time zone', hint: 'e.g. Europe/London' },
  { key: 'defaultCurrency', label: 'Currency', hint: 'e.g. GBP' },
  { key: 'publicBaseUrl', label: 'Tracking link address (optional)', type: 'url' },
];

export function Settings({ can }: { can: (op: string) => boolean }) {
  const loaded = useLoad<SettingsData | null>('settings');
  const [form, setForm] = useState<SettingsData>({});
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => {
    if (loaded.data !== null) setForm(loaded.data);
  }, [loaded.data]);
  if (loaded.error !== null) return <ErrorNote error={loaded.error} />;
  return (
    <>
      <Header title="Settings" />
      <SettingsTabs current="settings" can={can} />
      <Card title="Your business">
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            const settings = Object.fromEntries(
              Object.entries(form).filter(([, v]) => v !== '' && v !== undefined),
            );
            void run(() => call('saveSettings', { settings })).then((ok) => {
              setSaved(ok);
              loaded.reload();
            });
          }}
        >
          {TEXT_FIELDS.map((f) => (
            <Field key={f.key} label={f.label}>
              <input
                type={f.type ?? 'text'}
                placeholder={f.hint}
                value={typeof form[f.key] === 'string' ? (form[f.key] as string) : ''}
                onChange={(e) => {
                  setSaved(false);
                  setForm({ ...form, [f.key]: e.target.value });
                }}
              />
            </Field>
          ))}
          <Field label="Most marketing emails per hour">
            <input
              type="number"
              min="1"
              value={form.emailsPerHour ?? ''}
              onChange={(e) => {
                setSaved(false);
                const next = { ...form };
                if (e.target.value === '') Reflect.deleteProperty(next, 'emailsPerHour');
                else next.emailsPerHour = Number(e.target.value);
                setForm(next);
              }}
            />
          </Field>
          <ErrorNote error={error} />
          {saved ? <p className="muted">Saved.</p> : null}
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              Save settings
            </button>
          </div>
        </form>
      </Card>
      <Connections />
      {can('connectRelay') ? <RelayCard /> : null}
      <LocalAi />
    </>
  );
}

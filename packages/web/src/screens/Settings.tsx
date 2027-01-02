import { SimpleViewCard, StaysOnCard } from './Ease.js';
import { useEffect, useState } from 'react';
import { LateFeeRuleCard } from './MoneyExtras.js';
import { call, setZone, when, type Backup } from '../api.js';
import { ActionButton } from '../kit.js';
import { CurrenciesCard } from '../currency.js';
import { SpeedCard } from './AiSpeed.js';
import { Connections, LocalAi } from './Connections.js';
import { SenderCheckCard } from './EmailExtras.js';
import { AiStopCard } from './AiControl.js';
import { RelayCard, SettingsTabs } from './Admin.js';
import { LanguageCard } from './Language.js';
import { SafetyCard } from './Safety.js';
import { useTeam } from '../owners.js';
import { Card, Empty, ErrorNote, Field, Header, useAction, useLoad } from '../ui.js';

interface SettingsData {
  businessName?: string;
  fromName?: string;
  fromEmail?: string;
  replyTo?: string;
  postalAddress?: string;
  publicBaseUrl?: string;
  timezone?: string;
  defaultCurrency?: string;
  emailsPerHour?: number | null;
  emailsPerPersonPerWeek?: number | null;
  [key: string]: unknown;
}

const TEXT_FIELDS: { key: keyof SettingsData; label: string; type?: string; hint?: string }[] = [
  { key: 'businessName', label: 'Business name' },
  { key: 'fromName', label: 'Emails come from (name)' },
  { key: 'fromEmail', label: 'Emails come from (address)', type: 'email' },
  { key: 'replyTo', label: 'Replies go to (optional)', type: 'email' },
  { key: 'postalAddress', label: 'Postal address (the law asks for it in marketing emails)' },
  { key: 'timezone', label: 'Time zone', hint: 'e.g. Europe/London' },
  { key: 'defaultCurrency', label: 'Home currency', hint: 'e.g. GBP' },
  { key: 'publicBaseUrl', label: 'Tracking link address (optional)', type: 'url' },
];

export function Settings({
  can,
  aiChanged,
}: {
  can: (op: string) => boolean;
  aiChanged: () => void;
}) {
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
      <LanguageCard />
      {can('saveSimpleView') ? <SimpleViewCard /> : null}
      {can('staysOn') ? <StaysOnCard can={can} /> : null}
      <Card title="Your business">
        <form
          className="form-grid"
          onSubmit={(e) => {
            e.preventDefault();
            // An emptied box is sent as null, which removes the setting.
            const settings = Object.fromEntries(
              Object.entries(form).map(([k, v]) => [k, v === '' ? null : v]),
            );
            void run(async () => {
              await call('saveSettings', { settings });
              // The business's time zone may be the one these screens use.
              setZone((await call<{ zone?: string }>('me')).zone);
            }).then((ok) => {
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
                  setForm({
                    ...form,
                    [f.key]:
                      f.key === 'defaultCurrency' ? e.target.value.toUpperCase() : e.target.value,
                  });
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
                setForm({
                  ...form,
                  emailsPerHour: e.target.value === '' ? null : Number(e.target.value),
                });
              }}
            />
          </Field>
          <Field label="Most marketing emails one person gets in a week (optional)">
            <input
              type="number"
              min="1"
              max="50"
              value={form.emailsPerPersonPerWeek ?? ''}
              onChange={(e) => {
                setSaved(false);
                setForm({
                  ...form,
                  emailsPerPersonPerWeek: e.target.value === '' ? null : Number(e.target.value),
                });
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
      {can('currencies') ? (
        <CurrenciesCard
          key={loaded.data?.defaultCurrency ?? ''}
          canChange={can('setExchangeRate')}
        />
      ) : null}
      {can('saveLostReasons') ? <LostReasonsCard /> : null}
      {can('saveApprovalRule') ? <ApprovalRuleCard /> : null}
      {can('saveLateFeeRule') ? <LateFeeRuleCard /> : null}
      {can('saveDigestSettings') ? <DigestCard /> : null}
      <Connections />
      {can('checkSender') ? <SenderCheckCard /> : null}
      {can('connectRelay') ? <RelayCard can={can} /> : null}
      {can('safetyCheck') ? <SafetyCard /> : null}
      {can('backups') ? <BackupsCard canRestore={can('restoreBackup')} /> : null}
      <LocalAi />
      {can('aiSpeed') ? <SpeedCard /> : null}
      <AiStopCard can={can} changed={aiChanged} />
    </>
  );
}

/** The reasons the team picks from when a deal is lost, one per line. */
function LostReasonsCard() {
  const loaded = useLoad<string[]>('lostReasons');
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  const shown = text ?? loaded.data?.join('\n') ?? '';
  return (
    <Card title="Why deals are lost">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const reasons = shown
            .split('\n')
            .map((r) => r.trim())
            .filter((r) => r !== '');
          void run(() => call('saveLostReasons', { reasons })).then((ok) => {
            setSaved(ok);
            if (ok) {
              setText(null);
              loaded.reload();
            }
          });
        }}
      >
        <p className="muted">
          When a deal is lost, the team picks one of these reasons (or types their own). Put one
          reason on each line.
        </p>
        <Field label="Reasons">
          <textarea
            rows={6}
            value={shown}
            onChange={(e) => {
              setSaved(false);
              setText(e.target.value);
            }}
          />
        </Field>
        <ErrorNote error={error ?? loaded.error} />
        {saved ? <p className="muted">Saved.</p> : null}
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save reasons
          </button>
        </div>
      </form>
    </Card>
  );
}

interface ApprovalRule {
  maxDiscountPercent: number | null;
  maxTotal: number | null;
}

/** Which quotes need an admin's yes before they are sent. Empty boxes mean no limit. */
function ApprovalRuleCard() {
  const loaded = useLoad<ApprovalRule>('approvalRule');
  const [draft, setDraft] = useState<{ discount: string; total: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  const shown = draft ?? {
    discount: loaded.data?.maxDiscountPercent?.toString() ?? '',
    total: loaded.data?.maxTotal?.toString() ?? '',
  };
  const edit = (patch: Partial<typeof shown>) => {
    setSaved(false);
    setDraft({ ...shown, ...patch });
  };
  const num = (t: string) => (t.trim() === '' ? null : Number(t));
  return (
    <Card title="Quote approvals">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const rule = { maxDiscountPercent: num(shown.discount), maxTotal: num(shown.total) };
          void run(() => call('saveApprovalRule', { rule })).then((ok) => {
            setSaved(ok);
            if (ok) {
              setDraft(null);
              loaded.reload();
            }
          });
        }}
      >
        <p className="muted">
          A quote that goes over these needs an admin or owner to approve it before it can be sent.
          Leave a box empty for no limit.
        </p>
        <Field label="Needs approval when the discount is over (%)">
          <input
            type="number"
            min="0"
            max="100"
            step="any"
            value={shown.discount}
            onChange={(e) => {
              edit({ discount: e.target.value });
            }}
          />
        </Field>
        <Field label="Needs approval when the total is over">
          <input
            type="number"
            min="0"
            step="0.01"
            value={shown.total}
            onChange={(e) => {
              edit({ total: e.target.value });
            }}
          />
        </Field>
        <ErrorNote error={error ?? loaded.error} />
        {saved ? <p className="muted">Saved.</p> : null}
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save approval rule
          </button>
        </div>
      </form>
    </Card>
  );
}

const BACKUP_KINDS: Record<Backup['kind'], string> = {
  automatic: 'Daily',
  manual: 'Made by you',
  before_restore: 'Before a restore',
};

/** Copies of everything: one a day by itself, one whenever asked, and putting one back. */
function BackupsCard({ canRestore }: { canRestore: boolean }) {
  const loaded = useLoad<{ items: Backup[]; restorePending: string | null }>('backups');
  if (loaded.data === null) return <ErrorNote error={loaded.error} />;
  const { items, restorePending } = loaded.data;
  return (
    <Card
      title="Backups"
      actions={
        <ActionButton label="Back up now" run={() => call('backupNow')} done={loaded.reload} />
      }
    >
      <p className="muted">
        SAM backs up all your data once a day and keeps the last 14 daily copies. Backups you make
        yourself are kept until you remove them from the backups folder.
      </p>
      {restorePending === null ? null : (
        <p role="status">
          Restart SAM to finish restoring the backup from{' '}
          {when(items.find((b) => b.name === restorePending)?.createdAt ?? null)}. Your current data
          is backed up first.
        </p>
      )}
      {items.length === 0 ? (
        <Empty>No backups yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Made</th>
              <th>Kind</th>
              <th>Size</th>
              {canRestore ? <th /> : null}
            </tr>
          </thead>
          <tbody>
            {items.map((b) => (
              <tr key={b.name}>
                <td>{when(b.createdAt)}</td>
                <td>{BACKUP_KINDS[b.kind]}</td>
                <td>{(b.sizeBytes / 1_048_576).toFixed(1)} MB</td>
                {canRestore ? (
                  <td>
                    <ActionButton
                      label="Restore"
                      confirm={`Put back all your data as it was on ${when(b.createdAt)}? Anything added since then will be replaced (your current data is backed up first).`}
                      run={() => call('restoreBackup', { name: b.name })}
                      done={loaded.reload}
                    />
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

interface Digest {
  on: boolean;
  weekday: number;
  at: string;
  userIds: string[];
  nextAt: string | null;
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The weekly summary email: last week's numbers and what is waiting, for chosen people. */
function DigestCard() {
  const loaded = useLoad<Digest>('digestSettings');
  const team = useTeam();
  const [form, setForm] = useState<Digest | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  useEffect(() => {
    if (loaded.data !== null) setForm(loaded.data);
  }, [loaded.data]);
  if (form === null) return null;
  const change = (next: Partial<Digest>) => {
    setNote(null);
    setForm({ ...form, ...next });
  };
  return (
    <Card title="Weekly summary email">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const { on, weekday, at, userIds } = form;
          void run(() =>
            call('saveDigestSettings', { settings: { on, weekday, at, userIds } }),
          ).then((ok) => {
            if (!ok) return;
            setNote('Saved.');
            loaded.reload();
          });
        }}
      >
        <p className="muted">
          Last week&apos;s numbers and what is waiting (overdue tasks, open tickets, unpaid
          invoices), emailed from your mailbox to the people you choose.
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={form.on}
            onChange={(e) => {
              change({ on: e.target.checked });
            }}
          />
          Send it every week
        </label>
        <div className="form-grid">
          <Field label="Day">
            <select
              value={form.weekday}
              onChange={(e) => {
                change({ weekday: Number(e.target.value) });
              }}
            >
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i}>
                  {d}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Time">
            <input
              type="time"
              value={form.at}
              onChange={(e) => {
                change({ at: e.target.value });
              }}
            />
          </Field>
        </div>
        <p className="muted">Who gets it</p>
        {team.members.map((m) => (
          <label key={m.id} className="check">
            <input
              type="checkbox"
              checked={form.userIds.includes(m.id)}
              onChange={(e) => {
                change({
                  userIds: e.target.checked
                    ? [...form.userIds, m.id]
                    : form.userIds.filter((id) => id !== m.id),
                });
              }}
            />
            {m.name}
          </label>
        ))}
        {loaded.data?.nextAt != null ? (
          <p className="muted">Next one: {when(loaded.data.nextAt)}</p>
        ) : null}
        <ErrorNote error={error} />
        {note === null ? null : <p className="muted">{note}</p>}
        <div className="row">
          <button type="submit" className="primary" disabled={busy}>
            Save
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void run(() => call<{ sent: number }>('sendDigestNow')).then((ok) => {
                if (ok) setNote('Sent.');
              });
            }}
          >
            Send one now
          </button>
        </div>
      </form>
    </Card>
  );
}

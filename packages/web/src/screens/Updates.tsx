import { useEffect, useState } from 'react';
import { call, practising, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, ErrorNote, Field, Header, Loading, useAction, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { base64 } from './RecordCards.js';

type Can = (op: string) => boolean;
type Place = 'ok' | 'source' | 'image' | 'moved' | 'locked';

interface Status {
  version: string | null;
  build: string | null;
  news: string[];
  place: Place;
  looks: boolean;
  checks: boolean;
  auto: boolean;
  lastLookAt: string | null;
  problem: string | null;
  found: {
    version: string;
    build: string;
    news: string[];
    bytes: number;
    downloaded: boolean;
    later: boolean;
  } | null;
  working: { what: 'looking' | 'downloading' | 'installing'; percent: number | null } | null;
  last: { how: 'installed' | 'put-back' | 'not-moved' | 'still-open'; version: string } | null;
}

const megabytes = (n: number) => `${String(Math.ceil(n / 1_000_000))} MB`;

function News({ lines }: { lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <ul>
      {lines.map((l) => (
        <li key={l}>{l}</li>
      ))}
    </ul>
  );
}

/** Putting the new SAM in place by hand: always possible. */
function ByHand() {
  return (
    <ol>
      <li>Under Settings, Backups, press “Back up now”.</li>
      <li>Quit SAM (Cmd-Q).</li>
      <li>Open the new SAM.dmg and drag SAM to Applications. Choose “Replace”.</li>
      <li>Open SAM from Applications. Your data is still there: it is not inside the app.</li>
    </ol>
  );
}

const LAST: Record<Exclude<NonNullable<Status['last']>['how'], 'installed'>, string> = {
  'put-back':
    'did not start properly, so your earlier SAM was put back. A backup was made before the update.',
  'not-moved': 'could not be put in place. You still have the SAM you had.',
  'still-open': 'was not installed, because SAM did not close in time. Try again.',
};

function InstalledCard({ s }: { s: Status }) {
  return (
    <Card title="The SAM you have">
      {s.version === null ? (
        <p>This SAM runs from its source code, so it is updated there.</p>
      ) : (
        <>
          <p>
            SAM {s.version} <span className="muted small">(build {s.build})</span>
          </p>
          {s.news.length === 0 ? null : <h3>What is new in it</h3>}
          <News lines={s.news} />
        </>
      )}
      {s.last === null || s.last.how === 'installed' ? null : (
        <p className="error" role="alert">
          SAM {s.last.version} {LAST[s.last.how]}
        </p>
      )}
      {s.place === 'locked' ? (
        <p>
          This Mac account may not change the folder SAM is in. Someone with an administrator
          account can put a new SAM in place by hand, as described below.
        </p>
      ) : null}
    </Card>
  );
}

function FoundCard({ s, done }: { s: Status; done: () => void }) {
  const { busy, error, run } = useAction();
  const [closing, setClosing] = useState(false);
  const { found } = s;
  // In a browser this page stays open while SAM closes: it carries on with the new one.
  useEffect(() => {
    if (!closing) return;
    const timer = setInterval(() => {
      call<Status>('updates').then(
        (now) => {
          if (now.build !== s.build || now.last !== null) window.location.reload();
        },
        () => undefined,
      );
    }, 2000);
    return () => {
      clearInterval(timer);
    };
  }, [closing, s.build]);
  if (closing) {
    return (
      <Card title="Installing">
        <p role="status">
          SAM closes now and opens again by itself in a moment. If the new SAM does not start, the
          one you have now comes back.
        </p>
      </Card>
    );
  }
  if (found === null) return null;
  return (
    <Card title={`SAM ${found.version} is ready`}>
      {found.news.length === 0 ? null : <h3>What is new</h3>}
      <News lines={found.news} />
      <p className="muted">
        {found.downloaded ? 'It is on this Mac already.' : `Download: ${megabytes(found.bytes)}.`}{' '}
        SAM makes a backup of your data first, then closes and opens again. Automations wait
        meanwhile. macOS may ask you again for permissions you gave SAM earlier.
      </p>
      {found.later ? <p className="muted">You chose Later. It waits here.</p> : null}
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={busy || s.place !== 'ok'}
          onClick={() => {
            void run(async () => {
              if (!found.downloaded) await call('downloadUpdate');
              await call('installUpdate');
              setClosing(true);
            }).then((ok) => {
              if (!ok) done();
            });
          }}
        >
          {busy ? 'Getting it ready…' : 'Install now'}
        </button>
        {found.later ? null : (
          <ActionButton label="Later" run={() => call('updateLater')} done={done} />
        )}
      </div>
      <ErrorNote error={error} />
    </Card>
  );
}

const PIECE = 8_000_000;

function FileCard({ s, done }: { s: Status; done: () => void }) {
  const { busy, error, run } = useAction();
  const [percent, setPercent] = useState(0);
  const take = (files: File[]) =>
    run(async () => {
      const about = files.find((f) => f.name.toLowerCase().endsWith('.json'));
      const zip = files.find((f) => f.name.toLowerCase().endsWith('.zip'));
      if (about === undefined || zip === undefined || about.size > 100_000) {
        throw new Error(
          'Choose both files at once: the one that ends in .zip and the one that ends in .json.',
        );
      }
      setPercent(0);
      const { bytes } = await call<{ bytes: number }>('startUpdateFile', {
        description: await about.text(),
      });
      if (zip.size !== bytes) {
        throw new Error('That zip file does not belong to that description. Get both again.');
      }
      for (let at = 0; at < zip.size; at += PIECE) {
        await call('addUpdatePart', { at, data: await base64(zip.slice(at, at + PIECE)) });
        setPercent(Math.floor((Math.min(at + PIECE, zip.size) / zip.size) * 100));
      }
    }).then(done);
  return (
    <Card
      title={
        s.checks && s.place === 'ok'
          ? 'Choose a file I downloaded'
          : 'Put a new SAM in place by hand'
      }
    >
      {s.checks && s.place === 'ok' ? (
        <>
          <p>
            A new SAM comes as two files: one that ends in .zip and a small one that ends in .json.
            Choose both together. SAM checks that they really come from its maker.
          </p>
          <p className="muted small">
            Leave the zip as it is. Safari may unpack it by itself: then turn off “Open safe files
            after downloading” in Safari’s settings and download it again.
          </p>
          <Field label="The two files">
            <input
              type="file"
              multiple
              accept=".zip,.json"
              disabled={busy}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                // So the same files can be chosen again.
                e.target.value = '';
                if (files.length > 0) void take(files);
              }}
            />
          </Field>
          {busy ? <p role="status">Checking the files: {percent}%</p> : null}
          <ErrorNote error={error} />
        </>
      ) : null}
      {s.checks || s.version === null ? null : (
        <p>
          This copy of SAM was made without the key that proves an update is real, so it cannot
          check files.
        </p>
      )}
      {s.version === null ? <p>Only the SAM app can do this.</p> : null}
      {s.version !== null && (!s.checks || s.place !== 'ok') ? <ByHand /> : null}
      {s.checks && s.place === 'ok' ? (
        <details>
          <summary>By hand, with a SAM.dmg</summary>
          <ByHand />
        </details>
      ) : null}
    </Card>
  );
}

function AutoCard({ s, done }: { s: Status; done: () => void }) {
  // Kept here, so a quick second click never works from an answer that is still on its way.
  const [auto, setAuto] = useState(s.auto);
  const { error, run } = useAction();
  return (
    <Card title="Automatic updates">
      {s.looks ? (
        <>
          <p>
            SAM looks for a new version once a day. It sends nothing about you or your business.
            {s.lastLookAt === null ? '' : ` Last look: ${when(s.lastLookAt)}.`}
          </p>
          {s.problem === null ? null : <ErrorNote error={s.problem} />}
          {s.problem === null && s.lastLookAt !== null && s.found === null ? (
            <p role="status">You have the newest SAM.</p>
          ) : null}
          <label className="check">
            <input
              type="checkbox"
              checked={auto}
              onChange={(e) => {
                const on = e.target.checked;
                setAuto(on);
                void run(() => call('setAutoUpdate', { on })).then((ok) => {
                  if (!ok) setAuto(!on);
                });
              }}
            />
            Download by itself, ask before installing
          </label>
          <ErrorNote error={error} />
          <div className="row">
            <ActionButton label="Look now" run={() => call('lookForUpdate')} done={done} />
          </div>
        </>
      ) : (
        <p>
          These start once SAM’s maker has a place on the internet for new versions. Until then SAM
          does not look anywhere, and you can install a new SAM from a file.
        </p>
      )}
    </Card>
  );
}

/** Settings > Updates: which SAM this is, what is new, and installing a newer one. */
export function Updates({ can }: { can: Can }) {
  const { data: s, error, reload } = useLoad<Status>('updates');
  const working = s !== null && s.working !== null;
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(reload, 1500);
    return () => {
      clearInterval(timer);
    };
  }, [working, reload]);
  return (
    <>
      <Header title="Updates" />
      <SettingsTabs current="updates" can={can} />
      <ErrorNote error={error} />
      {s === null ? (
        error === null ? (
          <Loading what="updates" />
        ) : null
      ) : (
        <>
          {s.working?.what === 'downloading' && s.working.percent !== null ? (
            <p role="status">Downloading the new SAM: {s.working.percent}%</p>
          ) : null}
          <FoundCard s={s} done={reload} />
          <InstalledCard s={s} />
          {s.looks ? <AutoCard s={s} done={reload} /> : null}
          <FileCard s={s} done={reload} />
          {s.looks ? null : <AutoCard s={s} done={reload} />}
        </>
      )}
    </>
  );
}

/** For the owner, on every screen, until they install it or choose Later. */
export function UpdateBanner({ page }: { page: string }) {
  const { data } = useLoad<Status>(practising ? null : 'updates', {}, [page]);
  if (data?.found == null || data.found.later || page === 'updates') return null;
  return (
    <p className="practice-banner" role="status">
      <strong>SAM {data.found.version} is ready.</strong>{' '}
      <a href="#/updates">See what is new and install it</a>
    </p>
  );
}

/** SAM was opened without being put in Applications: said before anything else. */
export function MoveNote() {
  const { data } = useLoad<{ place?: Place }>('needsSetup');
  if (data?.place === undefined) return null;
  return (
    <div className="practice-banner" role="alert">
      <strong>Move SAM to Applications first.</strong>{' '}
      {data.place === 'image'
        ? 'SAM is still running from the disk image it came in.'
        : 'macOS is running SAM from a temporary, hidden place.'}{' '}
      Quit SAM (Cmd-Q), drag SAM to the Applications folder in Finder, and open it there. Otherwise
      it cannot be updated. Anything you already typed in is kept.
    </div>
  );
}

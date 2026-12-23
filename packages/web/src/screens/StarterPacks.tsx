import { useState } from 'react';
import { call } from '../api.js';
import { say } from '../language.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { SettingsTabs } from './Admin.js';
import { count } from './WorkReports.js';

type Kind = 'field' | 'pipeline' | 'template' | 'automation';
interface Item {
  kind: Kind;
  name: string;
  text: string;
  state: 'new' | 'added' | 'yours';
}
interface Pack {
  id: string;
  name: string;
  text: string;
  added: boolean;
  items: Item[];
}
const KINDS: [Kind, string][] = [
  ['field', say('Fields')],
  ['pipeline', say('Pipeline, with its stages')],
  ['template', say('Emails')],
  ['automation', say('Automations (switched off)')],
];

function PackCard({ pack, reload }: { pack: Pack; reload: () => void }) {
  const [note, setNote] = useState<{ text: string; kept: { name: string; why: string }[] } | null>(
    null,
  );
  const fresh = pack.items.filter((i) => i.state === 'new').length;
  return (
    <Card
      title={pack.name}
      actions={
        <div className="row">
          {pack.added ? <Badge tone="good">Added</Badge> : null}
          {fresh === 0 ? null : (
            <ActionButton
              label={pack.added ? 'Add what is missing' : 'Add this pack'}
              primary={!pack.added}
              run={async () => {
                const r = await call<{ added: number }>('addStarterPack', { id: pack.id });
                setNote({ text: `Added ${count(r.added, 'thing')}.`, kept: [] });
              }}
              done={reload}
            />
          )}
          {pack.added ? (
            <ActionButton
              label="Take it out"
              confirm="Take out what this pack added? What you use or changed stays."
              run={async () => {
                const r = await call<{ removed: number; kept: { name: string; why: string }[] }>(
                  'removeStarterPack',
                  { id: pack.id },
                );
                setNote({ text: `Took out ${count(r.removed, 'thing')}.`, kept: r.kept });
              }}
              done={reload}
            />
          ) : null}
        </div>
      }
    >
      <p>{pack.text}</p>
      {note === null ? null : (
        <div role="status">
          <p>{note.text}</p>
          {note.kept.length === 0 ? null : (
            <ul>
              {note.kept.map((k) => (
                <li key={k.name}>
                  “{k.name}” stays: {k.why}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <details>
        <summary>What is in it</summary>
        {KINDS.map(([kind, title]) => (
          <div key={kind}>
            <h3>{title}</h3>
            <ul>
              {pack.items
                .filter((i) => i.kind === kind)
                .map((i) => (
                  <li key={i.name}>
                    <strong>{i.name}</strong>{' '}
                    {i.state === 'yours' ? (
                      <Badge>You have this already; it stays yours</Badge>
                    ) : null}
                    <div className="muted small" style={{ whiteSpace: 'pre-line' }}>
                      {i.text}
                    </div>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </details>
    </Card>
  );
}

export function StarterPacks({ can }: { can: (op: string) => boolean }) {
  const list = useLoad<Pack[]>('starterPacks');
  return (
    <>
      <Header title="Starter packs" />
      <SettingsTabs current="packs" can={can} />
      <Card>
        <p className="muted">
          A quick start for your kind of business: fields, the stages of a sale, emails and
          automations. Look inside before you add one. The automations come switched off, so nothing
          is sent until you turn one on.
        </p>
      </Card>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="starter packs" />
      ) : (
        list.data.map((p) => <PackCard key={p.id} pack={p} reload={list.reload} />)
      )}
    </>
  );
}

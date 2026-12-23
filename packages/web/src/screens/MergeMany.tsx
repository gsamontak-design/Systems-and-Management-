import { useState } from 'react';
import { call } from '../api.js';
import { ActionButton } from '../kit.js';
import { Card, Empty, ErrorNote, useAction } from '../ui.js';

/** Records that look like the same person or company. */
export interface DuplicateGroup {
  why: string;
  records: { id: string; name: string; detail: string }[];
}

interface MergeResult {
  merged: number;
  failed: { keepId: string; mergeId: string; reason: string }[];
}

const keyOf = (g: DuplicateGroup) => g.records.map((r) => r.id).join();

/**
 * Groups of duplicates: choose which one is kept in each, then merge one group or every
 * picked group in one go. One that can't be merged is named, and the rest still are.
 */
export function DuplicateGroups({
  type,
  groups,
  empty,
  canMerge,
  reload,
}: {
  type: 'contact' | 'company';
  groups: DuplicateGroup[];
  /** What to say when there are none (left). */
  empty: string;
  canMerge: boolean;
  reload: () => void;
}) {
  const [kept, setKept] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<string[]>([]);
  const [result, setResult] = useState<string[]>([]);
  const { busy, error, run } = useAction();
  const path = type === 'contact' ? 'contacts' : 'companies';
  const plural = type === 'contact' ? 'people' : 'companies';
  const chosen = groups.filter((g) => picked.includes(keyOf(g)));
  const keepOf = (g: DuplicateGroup) =>
    g.records.find((r) => r.id === kept[keyOf(g)]) ?? g.records[0];
  const merge = async (list: DuplicateGroup[]) => {
    const names = new Map(list.flatMap((g) => g.records.map((r) => [r.id, r.name])));
    const r = await call<MergeResult>(
      type === 'contact' ? 'mergeManyContacts' : 'mergeManyCompanies',
      {
        groups: list.map((g) => {
          const keepId = keepOf(g)?.id;
          return { keepId, mergeIds: g.records.map((x) => x.id).filter((id) => id !== keepId) };
        }),
      },
    );
    setResult([
      `Merged ${String(r.merged)}.`,
      ...r.failed.map(
        (f) =>
          `${names.get(f.mergeId) ?? 'One'} was not merged into ${names.get(f.keepId) ?? 'the other'}: ${f.reason}`,
      ),
    ]);
    setPicked([]);
    reload();
  };
  const moved = chosen.reduce((n, g) => n + g.records.length - 1, 0);
  return (
    <>
      {canMerge && groups.length > 1 ? (
        <Card title="Merge many at once">
          <p className="muted">
            Check which one is kept in each group below, tick the groups you are sure about, then
            merge them together.
          </p>
          <div className="row">
            <label className="check">
              <input
                type="checkbox"
                aria-label={`Pick all groups of ${plural}`}
                checked={chosen.length === groups.length}
                onChange={(e) => {
                  setPicked(e.target.checked ? groups.map(keyOf) : []);
                }}
              />
              Pick all {groups.length}
            </label>
            <button
              type="button"
              className="primary"
              disabled={busy || chosen.length === 0}
              onClick={() => {
                const ask = `Merge ${String(moved)} ${plural} into the ${String(chosen.length)} you keep? Merging can't be undone.`;
                if (window.confirm(ask)) void run(() => merge(chosen));
              }}
            >
              {`Merge ${String(chosen.length)} picked ${chosen.length === 1 ? 'group' : 'groups'}`}
            </button>
          </div>
        </Card>
      ) : null}
      <ErrorNote error={error} />
      {result.length === 0 ? null : (
        <div role="status">
          {result.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
      {groups.length === 0 ? <Empty>{empty}</Empty> : null}
      {groups.map((g) => {
        const key = keyOf(g);
        const keep = keepOf(g);
        if (keep === undefined) return null;
        return (
          <Card key={key} title={`${keep.name} (${g.why})`}>
            <ul className="plain" role="radiogroup" aria-label={`Which one to keep: ${keep.name}`}>
              {g.records.map((r) => (
                <li key={r.id} className="row">
                  <a href={`#/${path}/${r.id}`}>{r.name}</a>
                  <span className="muted">{r.detail}</span>
                  {canMerge ? (
                    <label className="row">
                      <input
                        type="radio"
                        name={`keep-${key}`}
                        aria-label={`Keep ${r.name}, ${r.detail}`}
                        checked={r.id === keep.id}
                        onChange={() => {
                          setKept({ ...kept, [key]: r.id });
                        }}
                      />
                      Keep this one
                    </label>
                  ) : null}
                </li>
              ))}
            </ul>
            {canMerge ? (
              <div className="row">
                {groups.length > 1 ? (
                  <label className="row">
                    <input
                      type="checkbox"
                      aria-label={`Pick the group of ${keep.name}`}
                      checked={picked.includes(key)}
                      onChange={(e) => {
                        setPicked(
                          e.target.checked ? [...picked, key] : picked.filter((k) => k !== key),
                        );
                      }}
                    />
                    Pick this group
                  </label>
                ) : null}
                <ActionButton
                  label={`Merge into ${keep.name}`}
                  confirm={`Move everything onto ${keep.name} and ${type === 'contact' ? 'remove' : 'archive'} the others? Merging can't be undone.`}
                  run={() => merge([g])}
                />
              </div>
            ) : null}
          </Card>
        );
      })}
    </>
  );
}

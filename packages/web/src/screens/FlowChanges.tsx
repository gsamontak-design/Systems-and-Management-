import { useState } from 'react';
import { call, type ActionInfo } from '../api.js';
import { compareFlows } from '../compareFlows.js';
import type { Definition } from '../flow.js';
import { ErrorNote, useAction, useLoad } from '../ui.js';

/** What is different between two versions of an automation, side by side. */
export function FlowChanges({
  before,
  after,
  names = ['Before', 'After'],
}: {
  before: Definition;
  after: Definition;
  names?: [string, string];
}) {
  const actions = useLoad<ActionInfo[]>('actions');
  const labels = Object.fromEntries((actions.data ?? []).map((a) => [a.name, a.label]));
  const changes = compareFlows(before, after, labels);
  if (changes.length === 0) return <p className="muted">They do exactly the same.</p>;
  return (
    <div className="table-scroll">
      <table className="flow-changes">
        <thead>
          <tr>
            <th>What</th>
            <th>{names[0]}</th>
            <th>{names[1]}</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((c, i) => (
            <tr key={i}>
              <th scope="row">{c.what}</th>
              <td>{c.before ?? <span className="muted">not there</span>}</td>
              <td>{c.after ?? <span className="muted">not there</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Choose two saved versions and see what changed between them. */
export function CompareVersions({ id, versions }: { id: string; versions: number[] }) {
  const [pick, setPick] = useState<[number, number]>([versions[1] ?? 1, versions[0] ?? 1]);
  const [shown, setShown] = useState<{
    before: Definition;
    after: Definition;
    names: [string, string];
  } | null>(null);
  const action = useAction();
  if (versions.length < 2) return null;
  const choose = (at: 0 | 1, label: string) => (
    <select
      aria-label={label}
      value={pick[at]}
      onChange={(e) => {
        const v = Number(e.target.value);
        setPick(at === 0 ? [v, pick[1]] : [pick[0], v]);
        setShown(null);
      }}
    >
      {versions.map((v) => (
        <option key={v} value={v}>
          Version {v}
        </option>
      ))}
    </select>
  );
  return (
    <>
      <div className="row">
        {choose(0, 'Older version to compare')}
        {choose(1, 'Newer version to compare')}
        <button
          type="button"
          className="small"
          disabled={action.busy || pick[0] === pick[1]}
          onClick={() => {
            void action.run(async () => {
              const [before, after] = await Promise.all(
                pick.map((version) => call<Definition>('workflowVersion', { id, version })),
              );
              if (before === undefined || after === undefined) return;
              setShown({
                before,
                after,
                names: [`Version ${String(pick[0])}`, `Version ${String(pick[1])}`],
              });
            });
          }}
        >
          Compare
        </button>
      </div>
      {shown === null ? null : <FlowChanges {...shown} />}
      <ErrorNote error={action.error} />
    </>
  );
}

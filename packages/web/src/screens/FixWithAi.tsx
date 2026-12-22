import { useState } from 'react';
import { call } from '../api.js';
import type { Definition } from '../flow.js';
import { ErrorNote, useAction } from '../ui.js';
import { FlowChanges } from './FlowChanges.js';

interface Proposal {
  nodeId: string;
  explanation: string;
  params: Record<string, unknown> | null;
  before: Definition;
  after: Definition | null;
}

/** On a failed run: the local AI explains the error and may propose a change to that step. */
export function FixWithAi({
  runId,
  onUse,
}: {
  runId: string;
  onUse: (nodeId: string, params: Record<string, unknown>) => void;
}) {
  const [found, setFound] = useState<Proposal | null>(null);
  const [used, setUsed] = useState(false);
  const action = useAction();
  return (
    <div className="small">
      {found === null ? (
        <button
          type="button"
          className="small"
          disabled={action.busy}
          onClick={() => {
            void action.run(async () => {
              setFound(await call<Proposal>('proposeFix', { id: runId }));
            });
          }}
        >
          {action.busy ? 'Reading the error…' : 'Explain and fix with AI'}
        </button>
      ) : (
        <div className="ai-review" role="status">
          <p>{found.explanation}</p>
          {found.after === null || found.params === null ? (
            <p className="muted">The AI has no change to propose for this step.</p>
          ) : (
            <>
              <FlowChanges before={found.before} after={found.after} />
              {used ? (
                <p>It is in the step now. Look it over, save it, then try the run again.</p>
              ) : (
                <div className="row">
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => {
                      onUse(found.nodeId, found.params ?? {});
                      setUsed(true);
                    }}
                  >
                    Use this fix
                  </button>
                  <button
                    type="button"
                    className="small"
                    onClick={() => {
                      setFound(null);
                    }}
                  >
                    No thanks
                  </button>
                </div>
              )}
              <p className="muted">
                The AI can be wrong. Nothing is saved or switched on until you do it.
              </p>
            </>
          )}
        </div>
      )}
      <ErrorNote error={action.error} />
    </div>
  );
}

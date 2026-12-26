import { useState } from 'react';
import { call } from '../api.js';
import type { Definition } from '../flow.js';
import { Card, Empty, ErrorNote, useAction } from '../ui.js';
import { FlowChanges } from './FlowChanges.js';

interface Review {
  runs: number;
  before: Definition;
  findings: { kind: string; nodeId: string; text: string; after: Definition | null }[];
  hasModel: boolean;
}

/** What could be better about an automation that works. Changes go into the editor, unsaved. */
export function ReviewAutomation({
  id,
  changed,
  onUse,
}: {
  id: string;
  /** Something is not saved yet: the review looks at the saved steps, so it waits. */
  changed: boolean;
  onUse: (after: Definition) => void;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [used, setUsed] = useState(false);
  const action = useAction();
  const words = useAction();
  const look = () => {
    setSummary(null);
    setUsed(false);
    void action.run(async () => {
      const r = await call<Review>('reviewAutomation', { id });
      setReview(r);
      if (r.findings.length > 0 && r.hasModel) {
        void words.run(async () => {
          setSummary((await call<{ summary: string | null }>('sumUpReview', { id })).summary);
        });
      }
    });
  };
  return (
    <Card title="Could it be better?">
      <p className="muted small">
        SAM looks at the steps and at what happened to the people who went through. Nothing changes
        until you save it.
      </p>
      <p>
        <button type="button" disabled={action.busy || changed} onClick={look}>
          {review === null ? 'Look it over' : 'Look again'}
        </button>
        {changed && !used ? <span className="muted small"> Save your changes first.</span> : null}
      </p>
      <ErrorNote error={action.error} />
      {used && changed ? (
        <p role="status">The change is in the steps now. Look it over and save it.</p>
      ) : review === null || used ? null : review.findings.length === 0 ? (
        <Empty>
          Nothing found.{' '}
          {review.runs < 10
            ? 'Once 10 people have finished, SAM can also say which steps nobody reaches.'
            : ''}
        </Empty>
      ) : (
        <>
          {words.busy ? <p className="muted">The AI is summing it up…</p> : null}
          {summary === null ? null : (
            <p role="status">
              <strong>In short (written by AI):</strong> {summary}
            </p>
          )}
          <ul className="plain" aria-label="What could be better">
            {review.findings.map((f) => {
              const { after } = f;
              return (
                <li key={`${f.kind}-${f.nodeId}`}>
                  <p>{f.text}</p>
                  {after === null ? null : (
                    <details>
                      <summary>See the change</summary>
                      <FlowChanges before={review.before} after={after} />
                      <button
                        type="button"
                        className="primary small"
                        disabled={changed}
                        onClick={() => {
                          onUse(after);
                          setUsed(true);
                        }}
                      >
                        Use this change
                      </button>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Card>
  );
}

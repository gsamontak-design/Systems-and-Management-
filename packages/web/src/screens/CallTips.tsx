import { useState } from 'react';
import { call } from '../api.js';
import { Card, ErrorNote, useAction, useLoad } from '../ui.js';

/** core's CallSide. */
interface Side {
  calls: number;
  questions: number;
  ourPercent: number | null;
  topics: Record<string, number>;
}

/** Two tips for the next call, and what won calls have that lost ones don't. */
export function CallTips({ noteId }: { noteId: string }) {
  const [tips, setTips] = useState<{ tip: string; quote: string }[] | null>(null);
  const { busy, error, run } = useAction();
  const sides = useLoad<{ won: Side; lost: Side }>('wonAndLostCalls').data;
  return (
    <Card title="Tips for the next call">
      {tips === null ? (
        <>
          <p className="muted">
            The AI on this computer reads the call and gives two tips. Only you see them; they are
            not kept.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setTips(await call('coachCall', { id: noteId }));
              });
            }}
          >
            {busy ? 'Reading the call…' : 'Give me two tips'}
          </button>
        </>
      ) : (
        <ul className="plain">
          {tips.map((t) => (
            <li key={t.quote}>
              <p>{t.tip}</p>
              <blockquote className="muted">“{t.quote}”</blockquote>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={error} />
      {sides === null || sides.won.calls === 0 || sides.lost.calls === 0 ? null : (
        <details>
          <summary>Calls of won deals next to lost ones</summary>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>In the last year</th>
                  <th>Won</th>
                  <th>Lost</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Calls</td>
                  <td>{sides.won.calls}</td>
                  <td>{sides.lost.calls}</td>
                </tr>
                <tr>
                  <td>Questions in a call</td>
                  <td>{sides.won.questions}</td>
                  <td>{sides.lost.questions}</td>
                </tr>
                {sides.won.ourPercent === null || sides.lost.ourPercent === null ? null : (
                  <tr>
                    <td>How much of it we talk</td>
                    <td>{sides.won.ourPercent}%</td>
                    <td>{sides.lost.ourPercent}%</td>
                  </tr>
                )}
                {Object.keys(sides.won.topics).map((t) => (
                  <tr key={t}>
                    <td>Names “{t}”</td>
                    <td>{sides.won.topics[t]}%</td>
                    <td>{sides.lost.topics[t]}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {Math.min(sides.won.calls, sides.lost.calls) < 10 ? (
            <p className="muted small">
              With fewer than 10 calls on each side, a difference can be chance.
            </p>
          ) : null}
        </details>
      )}
    </Card>
  );
}

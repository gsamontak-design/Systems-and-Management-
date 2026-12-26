import { useState } from 'react';
import { call, when } from '../api.js';
import { Card, ErrorNote, useAction, useLoad } from '../ui.js';

interface View {
  last: { model: string; readyMs: number; answerMs: number; recordsMs: number; at: string } | null;
  asked: { count: number; middleMs: number | null };
}

const time = (ms: number) =>
  ms < 100
    ? 'less than 0.1 seconds'
    : ms < 60_000
      ? `${(ms / 1000).toFixed(1)} seconds`
      : `${String(Math.floor(ms / 60_000))} min ${String(Math.round((ms % 60_000) / 1000))} s`;

/** Measures the AI on this computer, so nobody has to believe a promise about speed. */
export function SpeedCard() {
  const load = useLoad<View>('aiSpeed');
  const [fresh, setFresh] = useState<View | null>(null);
  const { busy, error, run } = useAction();
  const v = fresh ?? load.data;
  return (
    <Card title="How fast is my AI?">
      <p className="muted">
        SAM times your AI with one short question. It can take a minute or two when the AI was not
        in use, because it has to be loaded first. Other heavy programs make it slower.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          void run(async () => {
            setFresh(await call<View>('checkAiSpeed'));
          });
        }}
      >
        {busy ? 'Measuring…' : v?.last == null ? 'Measure now' : 'Measure again'}
      </button>
      <ErrorNote error={error ?? load.error} />
      {v?.last == null ? null : (
        <>
          <table>
            <caption className="muted small">
              Measured {when(v.last.at)} with {v.last.model}
            </caption>
            <tbody>
              <tr>
                <th scope="row">Getting ready</th>
                <td>{time(v.last.readyMs)}</td>
              </tr>
              <tr>
                <th scope="row">One short answer after that</th>
                <td>{time(v.last.answerMs)}</td>
              </tr>
              <tr>
                <th scope="row">A question your records answer by themselves</th>
                <td>{time(v.last.recordsMs)}</td>
              </tr>
            </tbody>
          </table>
          <p className="muted small">
            SAM gets the AI ready when you open a chat, so the first wait is often over before you
            finish typing. Questions such as “What is overdue?”, “Which deals are open?”, “How many
            customers do I have?” and “What is Ann Lee’s phone number?” are read straight from your
            records.
          </p>
        </>
      )}
      {v?.asked.middleMs == null ? null : (
        <p>
          In the last 30 days,{' '}
          {v.asked.count === 1
            ? 'the one question asked'
            : `half of the ${String(v.asked.count)} questions asked`}{' '}
          took {time(v.asked.middleMs)}
          {v.asked.count === 1 ? '' : ' or less'}.
        </p>
      )}
    </Card>
  );
}

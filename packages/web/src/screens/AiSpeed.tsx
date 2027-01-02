import { useState } from 'react';
import { call, when } from '../api.js';
import { CopyBox } from '../kit.js';
import { Card, ErrorNote, useAction, useLoad } from '../ui.js';

interface View {
  last: {
    model: string;
    readyMs: number;
    answerMs: number;
    firstWordMs?: number;
    computer?: string;
    recordsMs: number;
    at: string;
  } | null;
  crowd?: { firstWordMs: number[]; answerMs: number[]; at: string };
  asked: { count: number; middleMs: number | null };
}

const time = (ms: number) =>
  ms < 100
    ? 'less than 0.1 seconds'
    : ms < 60_000
      ? `${(ms / 1000).toFixed(1)} seconds`
      : `${String(Math.floor(ms / 60_000))} min ${String(Math.round((ms % 60_000) / 1000))} s`;

/** What the last of this many people waited, and how many get an answer within a minute. */
function Crowd({ crowd }: { crowd: NonNullable<View['crowd']> }) {
  const inMinute = crowd.answerMs.filter((ms) => ms <= 60_000).length;
  return (
    <>
      <table className="table">
        <caption className="muted small">
          Measured {when(crowd.at)}. The longest wait of all.
        </caption>
        <thead>
          <tr>
            <th scope="col">Asking at once</th>
            <th scope="col">First words</th>
            <th scope="col">Whole answer</th>
          </tr>
        </thead>
        <tbody>
          {[2, 5, 10].map((n) => (
            <tr key={n}>
              <th scope="row">{n} people</th>
              <td>{time(crowd.firstWordMs[n - 1] ?? 0)}</td>
              <td>{time(crowd.answerMs[n - 1] ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        {inMinute === 0
          ? 'On this computer even one answer takes more than a minute.'
          : inMinute === crowd.answerMs.length
            ? `This computer answers ${String(inMinute)} or more people who ask in the same minute.`
            : `This computer answers about ${String(inMinute)} ${inMinute === 1 ? 'person' : 'people'} a minute.`}{' '}
        These were short questions; long ones take longer. Customers who wait on a screen go first,
        and night work goes last.
      </p>
    </>
  );
}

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
        in use, because it has to be loaded first. Other heavy programs make it slower. SAM suggests
        a Mac with an Apple chip and 16 GB of memory or more.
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
          <table className="table">
            <caption className="muted small">
              Measured {when(v.last.at)} with {v.last.model}
              {v.last.computer === undefined ? '' : ` on ${v.last.computer}`}
            </caption>
            <tbody>
              <tr>
                <th scope="row">Getting ready</th>
                <td>{time(v.last.readyMs)}</td>
              </tr>
              <tr>
                <th scope="row">First words on the screen after that</th>
                <td>{v.last.firstWordMs === undefined ? '' : time(v.last.firstWordMs)}</td>
              </tr>
              <tr>
                <th scope="row">One whole short answer</th>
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
          {v.last.firstWordMs === undefined || v.last.computer === undefined ? null : (
            <CopyBox
              label="This result in one line"
              value={`${v.last.computer}: getting ready ${time(v.last.readyMs)}, first words ${time(v.last.firstWordMs)}, whole answer ${time(v.last.answerMs)} (${v.last.model})`}
            />
          )}
          <h3>When more people ask at once</h3>
          <p className="muted">
            SAM asks the AI ten short questions at the same moment, as ten people would. Count on a
            few minutes, and nobody else gets a quick answer meanwhile.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void run(async () => {
                setFresh(await call<View>('checkAiCrowd'));
              });
            }}
          >
            {busy ? 'Measuring…' : 'Measure with ten people'}
          </button>
          {v.crowd === undefined ? null : <Crowd crowd={v.crowd} />}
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

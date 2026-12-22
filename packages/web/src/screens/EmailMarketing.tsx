import { ErrorNote, useLoad } from '../ui.js';

/** Parts of the Emails screens: timing, tests of several subject lines, and robots. */

const people = (n: number) => `${String(n)} ${n === 1 ? 'person' : 'people'}`;

export interface RobotCounts {
  opened: number;
  clicked: number;
}

/** What was left out of the results, and that it is a best guess. */
export function RobotNote({ robots }: { robots: RobotCounts }) {
  const parts = [
    ...(robots.opened > 0 ? [`${String(robots.opened)} opened`] : []),
    ...(robots.clicked > 0 ? [`${String(robots.clicked)} clicked`] : []),
  ];
  if (parts.length === 0) return null;
  return (
    <p className="muted">
      Left out: {parts.join(' and ')} only by a program, such as a mail security scanner or Apple
      Mail, which loads pictures whether or not anyone reads the email. Some of those people may
      have read it; SAM can’t tell, so it doesn’t count them.
    </p>
  );
}

export interface SubjectVerdict {
  verdict: 'too_little' | 'unclear' | 'clear';
  best: string;
}

export function SubjectTestNote({ test }: { test: SubjectVerdict | null }) {
  if (test === null) return null;
  return (
    <p>
      {test.verdict === 'clear'
        ? `Clear result: “${test.best}” was opened more, by more than luck would explain.`
        : test.verdict === 'unclear'
          ? 'Not clear: the difference is small enough to be luck, so don’t read much into it.'
          : 'Too few to tell: each subject line needs at least 100 emails sent, and 10 opens in all.'}
    </p>
  );
}

/** Up to three other subject lines to test against the email's own. */
export function SubjectLines({
  value,
  onChange,
}: {
  value: string[];
  onChange: (lines: string[]) => void;
}) {
  const rows = value.length === 0 ? [''] : value;
  return (
    <>
      {rows.map((line, i) => (
        <label key={i} className="field">
          <span>
            {i === 0
              ? 'Test another subject line (optional)'
              : `Subject line ${'ABCD'.charAt(i + 1)} to test`}
          </span>
          <input
            value={line}
            maxLength={300}
            placeholder={i === 0 ? 'e.g. {{firstName}}, your spring flowers are here' : ''}
            onChange={(e) => {
              onChange(rows.map((x, j) => (j === i ? e.target.value : x)));
            }}
          />
        </label>
      ))}
      {rows.length < 3 && rows.every((l) => l.trim() !== '') ? (
        <button
          type="button"
          className="small"
          onClick={() => {
            onChange([...rows, '']);
          }}
        >
          Test one more
        </button>
      ) : null}
    </>
  );
}

/** How a test will go, with a warning when the groups are too small to learn from. */
export function TestPlan({
  lines,
  size,
  percent,
  hours,
}: {
  /** All of them, the email's own included. */
  lines: number;
  size: number;
  percent: number;
  hours: number;
}) {
  const each = Math.floor((size * Math.floor(percent / lines)) / 100);
  return (
    <p className="muted">
      Each of the {lines} subject lines goes to about {people(each)}.
      {percent === 100
        ? ''
        : ` After ${String(hours)} hours the one opened most goes to everyone else, even if it is only slightly ahead.`}
      {each < 100 ? ' With fewer than 100 people each, the result can easily be luck.' : ''}
    </p>
  );
}

const hourWords = (h: number) => `${String(h)}:00`;

/** Sending at the hour each person usually reads, and what that means for this list. */
export function BestTime({
  segmentId,
  value,
  onChange,
  blocked,
}: {
  segmentId: string;
  value: boolean;
  onChange: (on: boolean) => void;
  /** A test that waits for a winner can't also spread over a day. */
  blocked: boolean;
}) {
  const r = useLoad<{
    own: number;
    others: number;
    usual: { hour: number; from: 'everyone' | 'usual' };
  }>(value && segmentId !== '' && !blocked ? 'bestTimes' : null, { segmentId });
  return (
    <>
      <label className="row">
        <input
          type="checkbox"
          checked={value && !blocked}
          disabled={blocked}
          onChange={(e) => {
            onChange(e.target.checked);
          }}
        />
        Send at the best time for each person
      </label>
      {blocked ? (
        <p className="muted">
          Best time spreads the email over a day, so it can’t be used while a test waits for a
          winner. Test on everyone to use both.
        </p>
      ) : value ? (
        <p className="muted">
          Each email waits up to a day for the hour that person usually opens or clicks.
          {r.data === null
            ? ''
            : ` ${people(r.data.own)} on this list ${r.data.own === 1 ? 'has' : 'have'} read enough to tell. The other ${String(r.data.others)} get it around ${hourWords(r.data.usual.hour)}, ${r.data.usual.from === 'everyone' ? 'when most of your readers do' : 'as SAM knows too little about your readers yet'}.`}{' '}
          Keep SAM running, as it can only send while it is open.
        </p>
      ) : null}
      <ErrorNote error={r.error} />
    </>
  );
}

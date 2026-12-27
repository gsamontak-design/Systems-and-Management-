import { useState } from 'react';
import { SimpleViewCard } from './Ease.js';
import { say } from '../language.js';
import { call, day } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, useAction, useLoad, go } from '../ui.js';

type Can = (op: string) => boolean;

// ---------------------------------------------------------------- First steps

type Step = 'business' | 'mailbox' | 'people' | 'list';
interface FirstSteps {
  steps: { step: Step; state: 'todo' | 'done' | 'skipped' }[];
  finished: boolean;
}

const STEPS: Record<Step, { title: string; why: string; button: string; to: string }> = {
  business: {
    title: 'Add your business details',
    why: 'Your name and address go on quotes, invoices and emails.',
    button: 'Add details',
    to: 'settings',
  },
  mailbox: {
    title: 'Connect your mailbox',
    why: 'So SAM can send from your own address and catch replies.',
    button: 'Connect mailbox',
    to: 'settings',
  },
  people: {
    title: 'Bring in your people',
    why: 'Import a spreadsheet, or add your first customer by hand.',
    button: 'Import people',
    to: 'import',
  },
  list: {
    title: 'Make your first list',
    why: 'A list keeps similar people together, for example everyone who bought this year.',
    button: 'Make a list',
    to: 'lists',
  },
};

/** The first-run guide. It looks at what is really set up, so it picks up where people left off. */
function FirstStepsCard({ canSimple }: { canSimple: boolean }) {
  const loaded = useLoad<FirstSteps>('firstSteps');
  if (loaded.data === null || loaded.data.finished) return null;
  const { steps } = loaded.data;
  const next = steps.find((s) => s.state === 'todo')?.step;
  const left = steps.filter((s) => s.state === 'todo').length;
  return (
    <>
      <Card
        title="First steps"
        actions={
          <ActionButton
            label="Skip all"
            run={() => call('skipFirstStep', { step: 'all' })}
            done={loaded.reload}
          />
        }
      >
        <p className="muted">
          {String(left)} left. Leave any time: SAM remembers where you were. The{' '}
          <a href="#/guide">guide</a> explains every screen.
        </p>
        <ol className="list">
          {steps.map(({ step, state }) => (
            <li key={step} className="row between">
              <span>
                {state === 'done' ? '✓ ' : ''}
                {step === next ? <strong>{STEPS[step].title}</strong> : STEPS[step].title}
                {state === 'todo' ? (
                  <>
                    <br />
                    <span className="muted small">{STEPS[step].why}</span>
                  </>
                ) : null}
              </span>
              {state === 'todo' ? (
                <span className="row">
                  <a
                    className={step === next ? 'button primary' : 'button'}
                    href={`#/${STEPS[step].to}`}
                  >
                    {STEPS[step].button}
                  </a>
                  <ActionButton
                    label="Skip"
                    run={() => call('skipFirstStep', { step })}
                    done={loaded.reload}
                  />
                </span>
              ) : (
                <Badge tone={state === 'done' ? 'good' : 'plain'}>{say(state)}</Badge>
              )}
            </li>
          ))}
        </ol>
        <SampleOffer />
      </Card>
      {canSimple ? <SimpleViewCard /> : null}
    </>
  );
}

// ---------------------------------------------------------------- What to do next

interface NextAction {
  key: string;
  title: string;
  why: string;
  screen: string;
  id: string;
  button: string;
}
const FIRST = 3;

/** One ranked list of what is worth doing today, across everyone. Nothing shows when it is empty. */
function NextActions({ canSetAside }: { canSetAside: boolean }) {
  const list = useLoad<NextAction[]>('nextActions');
  const [all, setAll] = useState(false);
  const action = useAction();
  const aside = (a: NextAction, days: number | null) =>
    void action.run(() => call('setAsideAction', { key: a.key, days })).then(list.reload);
  if (list.data === null || list.data.length === 0) return <ErrorNote error={list.error} />;
  const shown = all ? list.data : list.data.slice(0, FIRST);
  return (
    <Card
      title="What to do next"
      actions={
        list.data.length > FIRST ? (
          <button
            type="button"
            className="link"
            onClick={() => {
              setAll(!all);
            }}
          >
            {all ? 'Show fewer' : `Show all ${String(list.data.length)}`}
          </button>
        ) : undefined
      }
    >
      <ErrorNote error={action.error} />
      <ol className="list">
        {shown.map((a) => (
          <li key={a.key} className="row between">
            <span>
              <strong>{a.title}</strong>
              <br />
              <span className="muted small">{a.why}</span>
            </span>
            <span className="row">
              <a
                className="button"
                href={`#/${a.screen}/${a.id}`}
                aria-label={`${a.button}: ${a.title}`}
              >
                {a.button}
              </a>
              {canSetAside ? (
                <select
                  aria-label={`Set aside: ${a.title}`}
                  value=""
                  disabled={action.busy}
                  onChange={(e) => {
                    aside(a, e.target.value === 'never' ? null : Number(e.target.value));
                  }}
                >
                  <option value="" disabled>
                    Not now
                  </option>
                  <option value="1">Tomorrow</option>
                  <option value="7">In a week</option>
                  <option value="never">Dismiss</option>
                </select>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

// ---------------------------------------------------------------- Sample data

interface SampleStatus {
  records: number;
  canAdd: boolean;
}

/** Says so while there is any sample data, with one button to remove it. */
function SampleData({ can }: { can: Can }) {
  const loaded = useLoad<SampleStatus>('sampleData');
  if (loaded.data === null) return null;
  const { records } = loaded.data;
  // The numbers all over Home change with it.
  const again = () => {
    window.location.reload();
  };
  if (records > 0) {
    return (
      <p className="notice row between" role="status">
        <span>
          You are looking at sample data ({String(records)} made-up records, marked “(sample)”). It
          is never emailed, and it counts in your numbers until you remove it.
        </span>
        {can('removeSampleData') ? (
          <ActionButton
            label="Remove sample data"
            confirm="Remove everything marked “(sample)”? Your own records are not touched."
            run={() => call('removeSampleData')}
            done={again}
          />
        ) : null}
      </p>
    );
  }
  return null;
}

/** Offers sample data to an empty SAM. */
export function SampleOffer() {
  const loaded = useLoad<SampleStatus>('sampleData');
  if (loaded.data?.canAdd !== true) return null;
  return (
    <p className="row between">
      <span className="muted">
        Want to look around first? Fill SAM with a few made-up customers. One click removes them.
      </span>
      <ActionButton
        label="Add sample data"
        run={() => call('addSampleData')}
        done={() => {
          go('/home');
          window.location.reload();
        }}
      />
    </p>
  );
}

// ---------------------------------------------------------------- An old safe copy

/** A clear warning when the copy in another place is old or its drive is missing. */
function CopyWarning() {
  const copy = useLoad<{
    lastGoodAt: string | null;
    missing: boolean;
    old: boolean;
    lastError: string | null;
  } | null>('awayBackup');
  if (copy.data === null || (!copy.data.old && !copy.data.missing)) return null;
  const { missing, lastGoodAt } = copy.data;
  return (
    <p className="notice notice-bad" role="alert">
      {missing
        ? 'The drive or folder for your safe copies is missing. Plug it in, or choose another place.'
        : 'Your safe copy is out of date.'}{' '}
      {lastGoodAt === null
        ? 'There is no good copy yet.'
        : `The last good copy is from ${day(lastGoodAt)}.`}{' '}
      <a href="#/copies">See safe copies</a>
    </p>
  );
}

/** What Home shows above its cards: only what needs doing. */
export function HomeStart({ can }: { can: Can }) {
  return (
    <>
      {can('awayBackup') && can('saveAwayBackup') ? <CopyWarning /> : null}
      <SampleData can={can} />
      {can('firstSteps') ? <FirstStepsCard canSimple={can('saveSimpleView')} /> : null}
      <NextActions canSetAside={can('setAsideAction')} />
    </>
  );
}

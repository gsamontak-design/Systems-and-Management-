import { useState } from 'react';
import { call, day, type DealPlan, type PlanStep } from '../api.js';
import { ActionButton, CopyBox, opt, SpecForm, type FieldSpec } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
interface Changed {
  plan: DealPlan;
  live: boolean;
  problem: string | null;
}

const STEP: FieldSpec[] = [
  { key: 'title', label: 'What has to be done', required: true, wide: true },
  {
    key: 'who',
    label: 'Who does it',
    type: 'select',
    required: true,
    options: opt(['us', 'buyer'], (w) => (w === 'us' ? 'Us' : 'The buyer')),
  },
  { key: 'dueOn', label: 'By (optional)', type: 'date' },
];

/** On a deal: the steps to a yes, shared with the buyer in their portal or by a private link. */
export function DealPlanCard({
  dealId,
  hasContact,
  can,
}: {
  dealId: string;
  hasContact: boolean;
  can: Can;
}) {
  const first = useLoad<DealPlan>('dealPlan', { dealId });
  const [answer, setAnswer] = useState<Changed | null>(null);
  // What was just ticked, until the answer is in.
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const action = useAction();
  const plan = answer?.plan ?? first.data;
  const change = async (op: string, args: Record<string, unknown> = {}) => {
    setAnswer(await call<Changed>(op, { dealId, ...args }));
  };
  if (plan === null) return <ErrorNote error={first.error} />;
  const mayEdit = can('savePlanStep');
  const shared = plan.inPortal || plan.link !== null;
  const tick = (s: PlanStep, done: boolean) => {
    setTicked((old) => ({ ...old, [s.id]: done }));
    void action
      .run(() => change('tickPlanStep', { id: s.id, done }))
      .then(() => {
        setTicked(({ [s.id]: _was, ...rest }) => rest);
      });
  };
  return (
    <Card title="Plan with the buyer">
      <p className="muted">
        The steps to get this done, and who does each. Once you share it, the buyer sees the plan
        and ticks off their own steps, and the deal’s owner is told.
      </p>
      {plan.steps.length === 0 ? <Empty>No steps yet.</Empty> : null}
      <ul className="list" aria-label="Steps of the plan">
        {plan.steps.map((s) =>
          editing === s.id ? (
            <li key={s.id}>
              <SpecForm
                specs={STEP}
                initial={{ title: s.title, who: s.who, dueOn: s.dueOn ?? '' }}
                submit="Save step"
                onCancel={() => {
                  setEditing(null);
                }}
                onSubmit={async (v) => {
                  await change('savePlanStep', { step: { id: s.id, ...v } });
                  setEditing(null);
                }}
              />
            </li>
          ) : (
            <li key={s.id}>
              <label className="check">
                <input
                  type="checkbox"
                  checked={ticked[s.id] ?? s.doneAt !== null}
                  disabled={!can('tickPlanStep')}
                  onChange={(e) => {
                    tick(s, e.target.checked);
                  }}
                />
                <span>{s.title}</span>
              </label>
              <span className="muted small">
                <Badge tone={s.who === 'buyer' ? 'warn' : 'plain'}>
                  {s.who === 'buyer' ? 'The buyer' : 'Us'}
                </Badge>{' '}
                {s.dueOn === null ? '' : `by ${day(s.dueOn)}`}
                {s.doneAt === null ? '' : ` · done ${day(s.doneAt)}`}
                {s.doneBy === null
                  ? ''
                  : ` by ${s.doneBy === 'The buyer' ? 'the buyer' : s.doneBy}`}
              </span>{' '}
              {mayEdit ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Change step ${s.title}`}
                  onClick={() => {
                    setEditing(s.id);
                  }}
                >
                  Change
                </button>
              ) : null}{' '}
              {can('deletePlanStep') ? (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove step ${s.title}`}
                  onClick={() => {
                    void action.run(() => change('deletePlanStep', { id: s.id }));
                  }}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ),
        )}
      </ul>
      {mayEdit ? (
        <details open={plan.steps.length === 0}>
          <summary>Add a step</summary>
          <SpecForm
            key={plan.steps.length}
            specs={STEP}
            initial={{ who: 'us' }}
            submit="Add step"
            onSubmit={(v) => change('savePlanStep', { step: v })}
          />
        </details>
      ) : null}
      {plan.steps.length > 0 && can('setPlanSharing') ? (
        <>
          <h3>Share it</h3>
          <SpecForm
            key={plan.title}
            specs={[{ key: 'title', label: 'What the buyer sees it is called', required: true }]}
            initial={{ title: plan.title }}
            submit="Save name"
            onSubmit={(v) => change('setPlanSharing', { sharing: v })}
          />
          <label className="check">
            <input
              type="checkbox"
              checked={ticked.portal ?? plan.inPortal}
              disabled={!hasContact || action.busy}
              onChange={(e) => {
                const inPortal = e.target.checked;
                setTicked((old) => ({ ...old, portal: inPortal }));
                void action
                  .run(() => change('setPlanSharing', { sharing: { inPortal } }))
                  .then(() => {
                    setTicked(({ portal: _was, ...rest }) => rest);
                  });
              }}
            />
            <span>
              {hasContact
                ? 'Show it in the customer portal of this deal’s contact'
                : 'Choose a contact for this deal to show it in their portal'}
            </span>
          </label>
          {plan.link === null ? (
            <ActionButton
              label="Make a private link to the plan"
              run={() => change('createPlanLink')}
            />
          ) : (
            <div className="row">
              {plan.link.url === null ? (
                <span className="muted">
                  Link made; it works once the website relay is connected.
                </span>
              ) : (
                <CopyBox
                  label={`Link to the plan (until ${day(plan.link.expiresAt)})`}
                  value={plan.link.url}
                />
              )}
              <ActionButton label="Stop the plan’s link" run={() => change('stopPlanLink')} />
            </div>
          )}
        </>
      ) : null}
      {shared && answer?.live === false ? (
        <p className="muted" role="status">
          {answer.problem ?? 'Saved, but not online yet. SAM will try again soon.'}
        </p>
      ) : null}
      <ErrorNote error={action.error} />
    </Card>
  );
}

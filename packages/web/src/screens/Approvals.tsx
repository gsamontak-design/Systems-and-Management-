import { call, when } from '../api.js';
import { Proof } from '../proof.js';
import { AutomationChecksCard } from './AutomationChecks.js';
import { ChangeApprovalCard } from './Changes.js';
import { MarketingApprovalCard } from './MarketingExtras.js';
import { Badge, Card, Empty, ErrorNote, Header, useAction, useLoad } from '../ui.js';

interface Change {
  id: string;
  tool: string;
  args: unknown;
  summary: string;
  requestedBy: string;
  status: string;
  result: string | null;
  createdAt: string;
  /** The sentence in a call or email it comes from, or why SAM proposes it. */
  sentence?: string;
  noteId?: string;
}
interface WorkflowApproval {
  enrollmentId: string;
  workflowName: string;
  contactId: string;
  question: string;
  /** The message as the customer would get it, when it holds words the AI wrote. */
  preview?: string;
  deadline: string;
}

/** Changes an AI asked for (an agent of yours, or an app such as Claude), and automations waiting for a yes or no. */
export function Approvals({ can }: { can: (op: string) => boolean }) {
  const waiting = useLoad<{ items: Change[] }>('pendingChanges', { status: 'waiting' });
  const recent = useLoad<{ items: Change[] }>('pendingChanges', { limit: 20 });
  const flows = useLoad<WorkflowApproval[]>(can('approvals') ? 'approvals' : null);
  const action = useAction();
  const reload = () => {
    waiting.reload();
    recent.reload();
    flows.reload();
  };
  return (
    <>
      <Header title="Approvals" />
      <ErrorNote error={action.error ?? waiting.error} />
      <Card title="Changes asked for by AI">
        {waiting.data?.items.length === 0 ? <Empty>Nothing is waiting.</Empty> : null}
        <ul className="list">
          {waiting.data?.items.map((c) => (
            <li key={c.id} className="row between">
              <span>
                <strong>{c.summary}</strong>
                <br />
                <span className="muted small">
                  {c.requestedBy} · {when(c.createdAt)}
                </span>
                {c.sentence === undefined ? null : (
                  <>
                    <br />
                    <span className="muted small">Because of: “{c.sentence}”</span>
                  </>
                )}
                {c.noteId === undefined ? null : (
                  <>
                    <br />
                    <a className="small" href={`#/call-notes/${c.noteId}`}>
                      Open the call notes
                    </a>
                  </>
                )}
                {c.sentence === undefined && c.noteId === undefined ? (
                  <Proof tool={c.tool} args={c.args} />
                ) : null}
              </span>
              {can('decideChange') ? (
                <span className="row">
                  <button
                    type="button"
                    className="primary"
                    disabled={action.busy}
                    onClick={() =>
                      void action
                        .run(() => call('decideChange', { id: c.id, approve: true }))
                        .then(reload)
                    }
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() =>
                      void action
                        .run(() => call('decideChange', { id: c.id, approve: false }))
                        .then(reload)
                    }
                  >
                    Decline
                  </button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </Card>
      {flows.data === null ? null : (
        <Card title="Automations waiting for you">
          {flows.data.length === 0 ? <Empty>No automation is waiting.</Empty> : null}
          <ul className="list">
            {flows.data.map((a) => (
              <li key={a.enrollmentId} className="row between">
                <span>
                  <strong>{a.question}</strong>
                  <br />
                  <span className="muted small">
                    {a.workflowName} · <a href={`#/contacts/${a.contactId}`}>contact</a> · answer by{' '}
                    {when(a.deadline)}
                  </span>
                  {a.preview === undefined ? null : (
                    <blockquote className="pre ai-preview" aria-label="The message">
                      {a.preview}
                    </blockquote>
                  )}
                  {a.preview === undefined ? null : (
                    <Proof text={a.preview} contactId={a.contactId} />
                  )}
                </span>
                {can('decideApproval') ? (
                  <span className="row">
                    <button
                      type="button"
                      className="primary"
                      disabled={action.busy}
                      onClick={() =>
                        void action
                          .run(() =>
                            call('decideApproval', {
                              enrollmentId: a.enrollmentId,
                              approved: true,
                            }),
                          )
                          .then(reload)
                      }
                    >
                      Yes
                    </button>
                    <button
                      type="button"
                      disabled={action.busy}
                      onClick={() =>
                        void action
                          .run(() =>
                            call('decideApproval', {
                              enrollmentId: a.enrollmentId,
                              approved: false,
                            }),
                          )
                          .then(reload)
                      }
                    >
                      No
                    </button>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {can('automationChecks') ? <AutomationChecksCard can={can} /> : null}
      {can('changeRequests') ? <ChangeApprovalCard can={can} /> : null}
      {can('marketingApprovals') ? <MarketingApprovalCard can={can} /> : null}
      <Card title="Recent decisions">
        <ul className="list">
          {recent.data?.items
            .filter((c) => c.status !== 'waiting')
            .map((c) => (
              <li key={c.id} className="row between">
                <span>{c.summary}</span>
                <Badge
                  tone={c.status === 'applied' ? 'good' : c.status === 'failed' ? 'bad' : 'plain'}
                >
                  {c.status}
                </Badge>
              </li>
            ))}
        </ul>
      </Card>
    </>
  );
}

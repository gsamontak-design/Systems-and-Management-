import { useState } from 'react';
import { call, day, type TicketTemplate } from '../api.js';
import { ActionButton, opt, SpecForm, type FieldSpec } from '../kit.js';
import { useTeam } from '../owners.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { useCustomerFields } from './Equipment.js';
import { SupportTabs } from './Service.js';

type Can = (op: string) => boolean;

interface RecurringTicket {
  id: string;
  templateName: string;
  contactName: string | null;
  companyName: string | null;
  every: string;
  nextOn: string;
  paused: boolean;
}

const lines = (v: unknown, separator: string) =>
  (typeof v === 'string' ? v : '')
    .split(separator)
    .map((s) => s.trim())
    .filter((s) => s !== '');

/** Ready-made tickets with a checklist, and tickets that open themselves on a schedule. */
export function TicketTemplates({ can }: { can: Can }) {
  const list = useLoad<TicketTemplate[]>('ticketTemplates');
  const [editing, setEditing] = useState<TicketTemplate | 'new' | null>(null);
  const [version, setVersion] = useState(0);
  const team = useTeam();
  const current = editing === 'new' ? null : editing;
  const names = team.members.map((m) => m.name);
  const fields: FieldSpec[] = [
    { key: 'name', label: 'Template name', required: true },
    { key: 'subject', label: 'Ticket subject', required: true },
    {
      key: 'priority',
      label: 'Priority',
      type: 'select',
      required: true,
      options: opt(['low', 'normal', 'high', 'urgent']),
    },
    {
      key: 'assignee',
      label: 'Who works on it',
      type: 'select',
      options: opt([
        ...new Set([...names, ...(current?.assignee == null ? [] : [current.assignee])]),
      ]),
    },
    { key: 'tags', label: 'Tags, with commas between' },
    { key: 'body', label: 'First message', type: 'textarea' },
    { key: 'steps', label: 'Checklist, one step on each line', type: 'textarea' },
  ];
  return (
    <>
      <Header title="Ticket templates">
        {can('createTicketTemplate') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New template
          </button>
        ) : null}
      </Header>
      <SupportTabs current="ticket-templates" can={can} />
      <p className="muted">
        For work you do again and again: pick a template when you open a ticket and it is filled in
        for you, checklist included.
      </p>
      {editing === null ? null : (
        <Card title={current === null ? 'New template' : `Edit “${current.name}”`}>
          <SpecForm
            key={current?.id ?? 'new'}
            specs={fields}
            initial={{
              name: current?.name ?? '',
              subject: current?.subject ?? '',
              priority: current?.priority ?? 'normal',
              assignee: current?.assignee ?? '',
              tags: current?.tags.join(', ') ?? '',
              body: current?.body ?? '',
              steps: current?.steps.join('\n') ?? '',
            }}
            submit="Save template"
            onCancel={() => {
              setEditing(null);
            }}
            onSubmit={async (v) => {
              const template = {
                assignee: null,
                body: null,
                ...v,
                tags: lines(v.tags, ','),
                steps: lines(v.steps, '\n'),
              };
              await (current === null
                ? call('createTicketTemplate', { template })
                : call('updateTicketTemplate', { id: current.id, patch: template }));
              setEditing(null);
              list.reload();
            }}
          />
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="templates" />
      ) : list.data.length === 0 ? (
        <Empty>No templates yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Template</th>
              <th>Subject</th>
              <th>Steps</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td>
                <td>{t.subject}</td>
                <td>{t.steps.length}</td>
                <td className="row">
                  {can('updateTicketTemplate') ? (
                    <button
                      type="button"
                      aria-label={`Edit ${t.name}`}
                      onClick={() => {
                        setEditing(t);
                      }}
                    >
                      Edit
                    </button>
                  ) : null}
                  {can('deleteTicketTemplate') ? (
                    <ActionButton
                      label="Delete"
                      confirm={`Delete “${t.name}”? Repeating tickets that use it stop too.`}
                      run={() => call('deleteTicketTemplate', { id: t.id })}
                      done={() => {
                        list.reload();
                        setVersion((v) => v + 1);
                      }}
                    />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <RepeatingTickets key={version} templates={list.data ?? []} can={can} />
    </>
  );
}

function RepeatingTickets({ templates, can }: { templates: TicketTemplate[]; can: Can }) {
  const list = useLoad<RecurringTicket[]>('recurringTickets');
  const [adding, setAdding] = useState(false);
  const customer = useCustomerFields();
  return (
    <Card
      title="Repeating tickets"
      actions={
        can('createRecurringTicket') && templates.length > 0 ? (
          <button
            type="button"
            onClick={() => {
              setAdding(true);
            }}
          >
            Add repeating ticket
          </button>
        ) : undefined
      }
    >
      <p className="muted">
        SAM opens these for you on the day. If SAM was closed that day, one ticket opens the next
        time it runs.
      </p>
      {adding ? (
        <SpecForm
          specs={[
            {
              key: 'templateId',
              label: 'Template',
              type: 'select',
              required: true,
              options: templates.map((t) => ({ value: t.id, label: t.name })),
            },
            {
              key: 'every',
              label: 'Opens every',
              type: 'select',
              required: true,
              options: opt(['week', 'month', 'quarter', 'year']),
            },
            { key: 'nextOn', label: 'First date', type: 'date', required: true },
            ...customer,
          ]}
          initial={{ templateId: templates[0]?.id ?? '', every: 'month' }}
          submit="Save repeating ticket"
          onCancel={() => {
            setAdding(false);
          }}
          onSubmit={async (repeat) => {
            await call('createRecurringTicket', { repeat });
            setAdding(false);
            list.reload();
          }}
        />
      ) : null}
      <ErrorNote error={list.error} />
      {list.data?.length === 0 ? (
        <Empty>
          {templates.length === 0 ? 'Make a template first, then set it to repeat.' : 'None yet.'}
        </Empty>
      ) : null}
      <ul className="plain">
        {list.data?.map((r) => (
          <li key={r.id} className="row">
            <strong>{r.templateName}</strong> every {r.every}
            {r.contactName === null && r.companyName === null
              ? null
              : ` for ${[r.contactName, r.companyName].filter((x) => x !== null).join(', ')}`}
            {r.paused ? (
              <Badge tone="warn">Paused</Badge>
            ) : (
              <span className="muted">next on {day(r.nextOn)}</span>
            )}
            {can('setRecurringTicketPaused') ? (
              <ActionButton
                label={r.paused ? 'Carry on' : 'Pause'}
                run={() => call('setRecurringTicketPaused', { id: r.id, paused: !r.paused })}
                done={list.reload}
              />
            ) : null}
            {can('deleteRecurringTicket') ? (
              <ActionButton
                label="Stop"
                confirm="Stop this repeating ticket? Tickets it already opened stay."
                run={() => call('deleteRecurringTicket', { id: r.id })}
                done={list.reload}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

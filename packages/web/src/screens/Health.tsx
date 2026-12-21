import type { CustomerHealth } from '../api.js';
import { Badge, Card, Empty, ErrorNote, Header, Loading, useLoad } from '../ui.js';
import { ContactTabs } from './ContactTools.js';

type Can = (op: string) => boolean;

/** How each customer is doing, from 0 to 100, always with the reasons. */
const LEVEL: Record<CustomerHealth['level'], [string, string]> = {
  good: ['Good', 'good'],
  watch: ['Keep an eye on', 'warn'],
  at_risk: ['At risk', 'bad'],
};
function Score({ health: h }: { health: CustomerHealth }) {
  const [label, tone] = LEVEL[h.level];
  return (
    <>
      <strong>{h.score}</strong> <Badge tone={tone}>{label}</Badge>
    </>
  );
}

function Reasons({ health: h }: { health: CustomerHealth }) {
  return (
    <ul className="plain">
      {h.reasons.map((r) => (
        <li key={r.text}>
          {r.text} {r.points === 0 ? null : <span className="muted">−{r.points}</span>}
        </li>
      ))}
    </ul>
  );
}

export function Health({ can }: { can: Can }) {
  const list = useLoad<CustomerHealth[]>('customersHealth');
  return (
    <>
      <Header title="Customer health" />
      <ContactTabs current="health" can={can} />
      <p className="muted">
        Everyone starts at 100 and loses points for late tickets, unhappy answers, overdue invoices,
        long silence and a contract about to end. What SAM does not know never counts against a
        customer. The ones most at risk come first.
      </p>
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="customer health" />
      ) : list.data.length === 0 ? (
        <Empty>
          No customers yet. They show here once they have a ticket, invoice or contract.
        </Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Customer</th>
              <th>Score</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((h) => (
              <tr key={h.id}>
                <td>
                  <a href={`#/${h.type === 'company' ? 'companies' : 'contacts'}/${h.id}`}>
                    {h.name}
                  </a>
                </td>
                <td>
                  <Score health={h} />
                </td>
                <td>
                  {h.reasons.length === 0 ? (
                    <span className="muted">Nothing against them</span>
                  ) : (
                    <Reasons health={h} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** On a company or contact page: the score, why, and what is not known. */
export function HealthCard({
  type,
  id,
  can,
}: {
  type: CustomerHealth['type'];
  id: string;
  can: Can;
}) {
  const data = useLoad<CustomerHealth>(can('customerHealth') ? 'customerHealth' : null, {
    type,
    id,
  });
  const h = data.data;
  if (h === null || h.reasons.length === 0) return null;
  return (
    <Card title="Customer health">
      <p>
        <Score health={h} />
      </p>
      <Reasons health={h} />
      {h.unknown.length === 0 ? null : (
        <p className="muted small">Not counted: {h.unknown.join('. ')}.</p>
      )}
    </Card>
  );
}

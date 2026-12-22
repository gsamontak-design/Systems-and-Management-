import { Badge, useLoad } from './ui.js';

interface Claim {
  text: string;
  sources: { label: string; screen: string; id?: string }[];
}

/**
 * Where each claim in something the AI wrote comes from, for the person approving it. The
 * customer never sees this. Shows nothing when there is nothing to check.
 */
export function Proof(
  about: { tool: string; args: unknown } | { text: string; contactId?: string | null },
) {
  const claims = useLoad<Claim[]>(
    'proof',
    'tool' in about
      ? { tool: about.tool, args: about.args ?? {} }
      : {
          text: about.text,
          ...(about.contactId == null ? {} : { contactId: about.contactId }),
        },
  );
  if (claims.error !== null) {
    return <p className="muted small">SAM could not check the claims here. Read it carefully.</p>;
  }
  if (claims.data === null || claims.data.length === 0) return null;
  const without = claims.data.filter((c) => c.sources.length === 0).length;
  return (
    <details className="proof" open={without > 0}>
      <summary className="small">
        {without === 0
          ? 'Every claim here has a source in SAM'
          : `${String(without)} ${without === 1 ? 'claim has' : 'claims have'} no source: check before you approve`}
      </summary>
      <ul className="list small" aria-label="Where each claim comes from">
        {claims.data.map((c, i) => (
          <li key={`${String(i)} ${c.text}`}>
            <span>“{c.text}”</span>{' '}
            {c.sources.length === 0 ? (
              <Badge tone="warn">no source found</Badge>
            ) : (
              c.sources.map((s, n) => (
                <span key={`${s.screen} ${s.id ?? s.label}`}>
                  {n === 0 ? 'from ' : ', '}
                  <a href={`#/${s.screen}${s.id === undefined ? '' : `/${s.id}`}`}>{s.label}</a>
                </span>
              ))
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

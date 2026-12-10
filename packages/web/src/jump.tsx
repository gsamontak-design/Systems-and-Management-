import { useEffect, useId, useState } from 'react';
import { Search } from 'lucide-react';
import { call, type SearchGroup } from './api.js';

const KINDS: Record<SearchGroup['kind'], [label: string, hash: (id: string) => string]> = {
  contact: ['Contact', (id) => `#/contacts/${id}`],
  company: ['Company', (id) => `#/companies/${id}`],
  deal: ['Deal', (id) => `#/deals/${id}`],
  ticket: ['Ticket', (id) => `#/tickets/${id}`],
  task: ['Task', (id) => `#/tasks/${id}`],
  article: ['Help article', (id) => `#/help/${id}`],
};

/**
 * "Jump to a page": type part of a screen's name and press Enter. Matching records (people,
 * companies, deals, tickets, tasks, help articles) show under the pages, found as you type.
 * Used many times a day, so it opens and closes with no animation at all.
 */
export function JumpTo({ pages }: { pages: { path: string; label: string }[] }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [records, setRecords] = useState<SearchGroup[]>([]);
  const list = useId();
  const wanted = text.trim().toLowerCase();
  const pageMatches =
    wanted === '' ? [] : pages.filter((p) => p.label.toLowerCase().includes(wanted)).slice(0, 7);
  const matches = [
    ...pageMatches.map((p) => ({ key: p.path, kind: null, label: p.label, hash: `#/${p.path}` })),
    ...(wanted.length < 2 ? [] : records).flatMap((g) =>
      g.hits.map((h) => ({
        key: `${g.kind}:${h.id}`,
        kind: KINDS[g.kind][0],
        label: h.detail === null ? h.title : `${h.title} · ${h.detail}`,
        hash: KINDS[g.kind][1](h.id),
      })),
    ),
  ];

  // Ask the server once typing pauses, and drop answers to text that has since changed.
  useEffect(() => {
    if (wanted.length < 2) {
      setRecords([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      call<SearchGroup[]>('search', { text: wanted }).then(
        (groups) => {
          if (live) setRecords(groups);
        },
        () => {
          if (live) setRecords([]);
        },
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [wanted]);
  useEffect(() => {
    document.getElementById(`${list}-${String(active)}`)?.scrollIntoView({ block: 'nearest' });
  }, [list, active]);

  const go = (hash: string) => {
    window.location.hash = hash;
    setText('');
    setActive(0);
  };
  return (
    <div className="jump">
      <Search aria-hidden="true" size={16} className="jump-icon" />
      <input
        type="search"
        role="combobox"
        aria-label="Jump to a page"
        aria-expanded={matches.length > 0}
        aria-controls={list}
        aria-activedescendant={matches.length > 0 ? `${list}-${String(active)}` : undefined}
        placeholder="Jump to a page or find a record…"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, matches.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter') {
            const m = matches[active];
            if (m !== undefined) go(m.hash);
          } else if (e.key === 'Escape') {
            setText('');
          }
        }}
      />
      {matches.length > 0 ? (
        <ul className="jump-list" role="listbox" id={list}>
          {matches.map((m, i) => (
            <li
              key={m.key}
              id={`${list}-${String(i)}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                go(m.hash);
              }}
              onMouseEnter={() => {
                setActive(i);
              }}
            >
              {m.kind === null ? null : <span className="jump-kind">{m.kind} </span>}
              {m.label}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

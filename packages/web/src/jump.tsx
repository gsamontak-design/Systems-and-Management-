import { useId, useState } from 'react';
import { Search } from 'lucide-react';

/**
 * "Jump to a page": type part of a screen's name and press Enter.
 * Used many times a day, so it opens and closes with no animation at all.
 */
export function JumpTo({ pages }: { pages: { path: string; label: string }[] }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const list = useId();
  const wanted = text.trim().toLowerCase();
  const matches =
    wanted === '' ? [] : pages.filter((p) => p.label.toLowerCase().includes(wanted)).slice(0, 7);
  const go = (path: string) => {
    window.location.hash = `#/${path}`;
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
        placeholder="Jump to a page…"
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
            if (m !== undefined) go(m.path);
          } else if (e.key === 'Escape') {
            setText('');
          }
        }}
      />
      {matches.length > 0 ? (
        <ul className="jump-list" role="listbox" id={list}>
          {matches.map((m, i) => (
            <li
              key={m.path}
              id={`${list}-${String(i)}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                go(m.path);
              }}
              onMouseEnter={() => {
                setActive(i);
              }}
            >
              {m.label}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

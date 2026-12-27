import { useState } from 'react';
import { GUIDES, guideFor, searchGuides, type Guide } from '../guides.js';
import { Card, Empty, Field, Header } from '../ui.js';

function GuideCard({ guide, allowed }: { guide: Guide; allowed: Set<string> }) {
  const also = guide.also?.filter((a) => allowed.has(a.path)) ?? [];
  return (
    <Card title={guide.title} actions={<a href={`#/${guide.path}`}>Open this screen</a>}>
      <p>{guide.about}</p>
      <ol className="guide-steps">
        {guide.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      {also.length === 0 ? null : (
        <>
          <h3>Also here</h3>
          <ul className="guide-steps">
            {also.map((a) => (
              <li key={a.path}>
                <a href={`#/${a.path}`}>{a.title}</a>: {a.text}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

/** Help inside SAM: a short guide for each screen this person may use. Works offline. */
export function GuidePage({
  about,
  allowed,
}: {
  about?: string | undefined;
  allowed: Set<string>;
}) {
  const [asked, setAsked] = useState('');
  const one = about === undefined ? undefined : guideFor(about);
  const found = (
    asked.trim() === '' ? (one === undefined ? GUIDES : [one]) : searchGuides(asked)
  ).filter((g) => allowed.has(g.path));
  return (
    <>
      <Header title="Guide">
        {one === undefined ? null : <a href="#/guide">All guides</a>}
        <a className="button" href={`#/get-help/${about ?? 'home'}`}>
          Get help
        </a>
      </Header>
      <Field label="Search the guide">
        <input
          type="search"
          value={asked}
          placeholder="For example: refund, import, backup"
          onChange={(e) => {
            setAsked(e.target.value);
          }}
        />
      </Field>
      {found.length === 0 ? <Empty>Nothing about that. Try one simple word.</Empty> : null}
      {found.map((g) => (
        <GuideCard key={g.path} guide={g} allowed={allowed} />
      ))}
    </>
  );
}

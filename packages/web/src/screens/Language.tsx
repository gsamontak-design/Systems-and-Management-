import { useState } from 'react';
import { call, type User } from '../api.js';
import { languageNow, LANGUAGES, rememberLanguage } from '../language.js';
import { TRANSLATED } from '../languages/translated.js';
import { Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

/** The language of someone's own screens. */
export function LanguageCard() {
  const me = useLoad<{ user: User }>('me');
  const [picked, setPicked] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  if (me.data === null) return <ErrorNote error={me.error} />;
  const { id } = me.data.user;
  return (
    <Card title="Language">
      <Field label="Language of your screens">
        <select
          value={picked ?? languageNow()}
          disabled={busy}
          onChange={(e) => {
            const language = e.target.value;
            setPicked(language);
            void run(async () => {
              await call('setLanguage', { userId: id, language });
              rememberLanguage(language);
              // Every screen takes its words when the page loads.
              window.location.reload();
            }).then((ok) => {
              if (!ok) setPicked(null);
            });
          }}
        >
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code} lang={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </Field>
      <p className="muted">
        Only you see this. The translations were made by a computer and no speaker has checked them
        yet. The menu, signing in, Home, Contacts, Deals, Tasks, Money (invoices, quotes, payments),
        Support (tickets, inbox, chats, help centre), Bookings, visits, calls, stock, orders,
        expenses, projects, time, the team’s week, the map, the marketing calendar, marketing emails
        and the first page of Settings are translated. Other screens, some cards, and messages about
        something that went wrong are still in English. What you and your customers wrote is never
        translated.
      </p>
      <ErrorNote error={error} />
    </Card>
  );
}

/** Says so on a screen that has no translation yet. */
export function StillEnglish({ screen }: { screen: string }) {
  if (languageNow() === 'en' || TRANSLATED.screens.includes(screen)) return null;
  return <p className="muted">This screen is still in English.</p>;
}

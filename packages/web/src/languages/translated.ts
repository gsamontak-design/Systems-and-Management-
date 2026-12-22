import { STAGES } from '../stages.js';

/**
 * The screens that are in every language; the others are still in English and say so. `files`
 * are the ones their words are in: test/language.test.ts checks those have a translation.
 */
export const TRANSLATED = {
  files: [
    'App.tsx',
    'ui.tsx',
    'kit.tsx',
    'jump.tsx',
    'bento.tsx',
    'owners.tsx',
    'care.tsx',
    'voice.tsx',
    'SavedViews.tsx',
    'currency.tsx',
    'Language.tsx',
    'Home.tsx',
    'Start.tsx',
    'Contacts.tsx',
    'Deals.tsx',
    'DealViews.tsx',
    'Tasks.tsx',
    'Settings.tsx',
    'SettingsForm.tsx',
    'Timeline.tsx',
  ],
  /** Words these screens take from a list or the server, asked for by hand with say(). */
  also: [
    ...STAGES.map((s) => s.replaceAll('_', ' ')),
    ...['Money in', 'Emails sent', 'Email open rate', 'Email click rate'],
    ...['done', 'skipped'],
    ...['Deals won', 'Support requests', 'Average first reply', 'Open deals (value)'],
    ...['Owed to you', 'Overdue invoices', 'Monthly recurring revenue', 'Open support requests'],
    ...['new', 'open', 'pending', 'solved', 'closed', 'draft', 'sent', 'accepted', 'declined'],
    ...['expired', 'paid', 'void', 'connected', 'left voicemail', 'no answer', 'busy'],
    ...['wrong number', 'completed', 'no show', 'rescheduled', 'cancelled'],
  ],
  screens: ['home', 'contacts', 'deals', 'tasks', 'settings'],
};

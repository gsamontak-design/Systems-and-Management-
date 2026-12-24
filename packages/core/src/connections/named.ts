import type { Ctx } from '../crm/context.js';
import { listOutgoingWebhooks } from '../events/outgoingWebhooks.js';
import { listInboundWebhooks } from '../security/inboundWebhooks.js';
import type { Line } from './catalogue.js';

/**
 * Apps people look for by name that need nothing of their own in SAM: they work through its
 * mailbox, calendar links, file import, accounting files or webhooks. Only apps whose way out
 * was read on the maker's own page (December 2026), or that follow a plain standard, are here.
 * Looked for and not found: GMX, LinkedIn, Pipedrive, Square, Booking.com.
 */

/** Its screen gives these their names (see OtherPrograms.tsx). */
const joined = (name: string) => (ctx: Ctx) =>
  [...listOutgoingWebhooks(ctx), ...listInboundWebhooks(ctx)].some(
    (h) => h.disabledAt === null && h.name.startsWith(name),
  );
const through = (name: 'n8n' | 'Make' | 'Zapier', needs: string): Line => ({
  id: name.toLowerCase(),
  name,
  area: 'Your website and other programs',
  text: 'Joins SAM to the many apps it knows, in both directions.',
  needs,
  path: 'other-programs',
  proof: 'maker',
  on: joined(name),
});

const mail = (
  id: string,
  name: string,
  proof: 'maker' | 'standard',
  steps: string[],
  help?: string,
): Line => ({
  id,
  name,
  area: 'Email, texts and chat',
  text: 'Sends from this address, and puts replies with the right person.',
  needs: 'Your address, and a password made for SAM alone where the maker offers one.',
  path: 'settings',
  proof,
  steps,
  ...(help === undefined ? {} : { help }),
  on: () => null,
});

const people = (id: string, name: string, help: string, steps: string[]): Line => ({
  id,
  name,
  area: 'Moving in',
  text: 'Brings in the people you keep there, once or again when you like.',
  needs: `The CSV file ${name} lets you save.`,
  path: 'import',
  proof: 'maker',
  steps: [...steps, 'In SAM, pick the file under Import. Look over the columns, then bring it in.'],
  help,
  on: () => null,
});

const books = (id: string, name: string, about: string): Line => ({
  id,
  name,
  area: 'Selling and money',
  text: `Puts your invoices from SAM in ${name}, so nobody types them twice. ${about}`,
  needs: `Your own ${name}. The files go in by hand.`,
  path: 'accounting',
  proof: 'tests',
  steps: [
    `Under Accounting files, choose ${name} and the dates.`,
    'Download the files.',
    `Bring them in with the import of ${name}. Try one invoice first.`,
    'Mark them as put in, so you never send one twice.',
  ],
  on: () => null,
});

export const NAMED: readonly Line[] = [
  mail(
    'icloud-mail',
    'iCloud Mail',
    'maker',
    [
      'Make an app-specific password for SAM on your Apple Account page.',
      'In SAM, open Settings, find Mailbox and choose iCloud Mail.',
      'Fill in your address and that password. SAM checks both before it saves.',
    ],
    'https://support.apple.com/102525',
  ),
  mail('yahoo-mail', 'Yahoo Mail', 'standard', [
    'Make an app password for SAM in the security part of your Yahoo account.',
    'In SAM, open Settings, find Mailbox and choose Yahoo Mail.',
    'Fill in your address and that password. SAM checks both before it saves.',
  ]),
  mail('zoho-mail', 'Zoho Mail', 'standard', [
    'If you sign in to Zoho in two steps, make an app password for SAM there.',
    'In SAM, open Settings, find Mailbox and choose Zoho Mail.',
    'Fill in your address and password. SAM checks both before it saves.',
  ]),
  mail('fastmail', 'Fastmail', 'standard', [
    'Make an app password for SAM in Fastmail. Its Basic plan does not allow this.',
    'In SAM, open Settings, find Mailbox and choose Other (your web host).',
    'Outgoing mail server: smtp.fastmail.com, port 465. Incoming mail server: imap.fastmail.com.',
    'Fill in your address and that password. SAM checks both before it saves.',
  ]),
  {
    id: 'airbnb',
    name: 'Airbnb calendar',
    area: 'Email, texts and chat',
    text: 'Nights that are booked on Airbnb are not offered on your booking pages.',
    needs: 'Your listing on Airbnb. It gives busy days only, not who is coming.',
    path: 'bookings',
    proof: 'maker',
    steps: [
      'In Airbnb, open the calendar of your listing, then Availability.',
      'Under Connect calendars, find the Airbnb calendar link for export and copy it.',
      'In SAM, open Bookings and paste it on a line of its own under Your calendars. Save.',
    ],
    help: 'https://www.airbnb.com/help/article/99',
    on: () => null,
  },
  people(
    'google-contacts',
    'Google Contacts',
    'https://support.google.com/contacts/answer/7199294',
    [
      'In Google Contacts, choose the people, open the menu with more actions and choose Export.',
      'Choose Google CSV.',
    ],
  ),
  people(
    'outlook-contacts',
    'Outlook contacts',
    'https://support.microsoft.com/en-us/outlook/people/import-or-export-contacts-in-outlook-using-a-csv-file',
    [
      'In Outlook, open People and choose Export contacts. On Outlook.com it is under Manage.',
      'Choose all contacts or one folder, then Export.',
    ],
  ),
  people('mailerlite', 'MailerLite', 'https://www.mailerlite.com/help/how-to-export-subscribers', [
    'In MailerLite, export only the people who are still subscribed, as CSV. You must be an administrator there.',
  ]),
  people(
    'constant-contact',
    'Constant Contact',
    'https://knowledgebase.constantcontact.com/articles/KnowledgeBase/33114-Export-Contacts-Out-of-Constant-Contact-and-into-a-Spreadsheet?lang=en_US',
    [
      'In Constant Contact, choose the contacts and export them from the Actions menu.',
      'The file waits for you in the list of imports and exports there.',
    ],
  ),
  people(
    'activecampaign',
    'ActiveCampaign',
    'https://help.activecampaign.com/hc/en-us/articles/221393808',
    ['In ActiveCampaign, open Contacts and export them. Its help page shows where.'],
  ),
  people('kajabi', 'Kajabi', 'https://help.kajabi.com/en/articles/17175324-export-contacts', [
    'In Kajabi, open Contacts and export them. Its help page shows where.',
  ]),
  people('intercom', 'Intercom', 'https://www.intercom.com/help/en/articles/8851609', [
    'In Intercom, open Contacts and export them as CSV. Its help page shows where.',
  ]),
  people(
    'wix',
    'Wix contacts',
    'https://support.wix.com/en/article/wix-contacts-exporting-your-contacts',
    [
      'In Wix, open your contact list and choose Export. Tick people first to take only some.',
      'Choose Regular CSV. One file holds up to 50,000 people.',
    ],
  ),
  people(
    'squarespace',
    'Squarespace contacts',
    'https://support.squarespace.com/hc/en-us/articles/360046485652-The-Contacts-panel',
    ['In Squarespace, open the Contacts panel and choose the export in the menu at the top right.'],
  ),
  people('calendly', 'Calendly', 'https://calendly.com/help/tracking-and-reporting', [
    'In Calendly, open the Calendar page, choose the meetings and select Export. The file names who came.',
  ]),
  books('quickbooks', 'QuickBooks Online', 'Works for invoices.'),
  books(
    'xero',
    'Xero',
    'Xero takes them in as drafts, so you can look first. Xero’s own list of columns could not be checked.',
  ),
  books('sage', 'Sage 50', ''),
  books('zoho-books', 'Zoho Books', 'You match the columns there.'),
  books('gnucash', 'GnuCash', 'GnuCash is free.'),
  through('n8n', 'n8n, on a computer of your own or in its paid cloud.'),
  through('Make', 'An account with Make. It has a free plan.'),
  through('Zapier', 'A paid Zapier plan: its webhook step is not in the free one.'),
];

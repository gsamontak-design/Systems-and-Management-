import type { Recipe } from '../ai/recipes.js';
import type { ReadyMade } from './library.js';

/** More ready-made automations. Each only does what its `why` says, and starts switched off. */
const make = (
  id: string,
  area: string,
  name: string,
  why: string,
  startWhen: string,
  steps: Recipe['steps'],
  stopWhen?: string[],
): ReadyMade => ({
  id,
  area,
  why,
  recipe: { name, startWhen, steps, ...(stopWhen === undefined ? {} : { stopWhen }) },
});

type Step = Recipe['steps'][number];
const task = (title: string, dueInDays = 0, priority?: 'high'): Extract<Step, { do: string }> => ({
  do: 'create_task',
  with: { title, dueInDays, ...(priority === undefined ? {} : { priority }) },
});
const tell = (message: string): Extract<Step, { do: string }> => ({
  do: 'notify_team',
  with: { message },
});
const days = (n: number) => ({ wait: { days: n } });

export const MORE_READY_MADE: readonly ReadyMade[] = [
  // ---- Sales ----
  make(
    'price-page',
    'Sales',
    'Follow up people who look at prices',
    'Someone you know opens a page with “pric” in its address: you get a task to ring them the same day.',
    'page.viewed',
    [
      {
        choose: '{{trigger.url}}',
        paths: [
          {
            when: 'contains',
            is: 'pric',
            steps: [task('{{fullName}} looked at your prices: get in touch', 0, 'high')],
          },
        ],
      },
    ],
  ),
  make(
    'quote-opened',
    'Sales',
    'Call when a quote is opened',
    'The first time a customer opens their quote, you hear about it and get a call to make the next day.',
    'quote.opened',
    [
      tell('{{fullName}} opened their quote'),
      task('Ask {{firstName}} if they have questions about the quote', 1),
    ],
    ['quote.accepted', 'quote.declined'],
  ),
  make(
    'lost-deal',
    'Sales',
    'Learn from lost deals',
    'A lost deal gets a short “what could we have done better” task, and a friendly check-in three months later.',
    'deal.lost',
    [
      task('Ask {{firstName}} why they chose not to go ahead', 2),
      days(90),
      task('Check in with {{firstName}}: has anything changed?'),
    ],
    ['deal.created', 'deal.won'],
  ),
  make(
    'stuck-deal',
    'Sales',
    'Wake up stuck deals',
    'A deal that has not moved for a while gets a task to pick it up again.',
    'deal.stuck',
    [task('Pick up the deal with {{fullName}} again', 0, 'high')],
  ),
  make(
    'missed-booking',
    'Sales',
    'Win back a cancelled booking',
    'After someone cancels a booking, you get a task to offer a new time, unless they book again first.',
    'booking.cancelled',
    [days(1), task('Offer {{firstName}} another time')],
    ['booking.created'],
  ),
  make(
    'prepare-booking',
    'Sales',
    'Prepare for every booking',
    'A new booking gives you a task to read up on the person before you meet.',
    'booking.created',
    [task('Prepare for the booking with {{fullName}}')],
  ),
  make(
    'after-meeting',
    'Sales',
    'Follow up after a meeting',
    'The day after a meeting is written down, you get a reminder to send what you promised.',
    'meeting.logged',
    [task('Send {{firstName}} what you agreed in the meeting', 1)],
  ),
  make(
    'reply-task',
    'Sales',
    'Answer email replies the same day',
    'Every reply to one of your emails becomes a task for today.',
    'email.replied',
    [task('Answer {{fullName}}: {{trigger.subject}}')],
  ),
  make(
    'enquiry-details',
    'Sales',
    'Read enquiries with AI',
    'The local AI takes the date and the budget out of an email reply and writes them in a note.',
    'email.replied',
    [
      {
        do: 'ai_extract',
        with: {
          text: '{{trigger.text}}',
          fields: [
            { name: 'date', description: 'the date they want' },
            { name: 'budget', description: 'the amount they want to spend' },
          ],
        },
      },
      {
        do: 'add_note',
        with: { text: 'From their email. Date: {{steps.s1.date}}. Budget: {{steps.s1.budget}}.' },
      },
    ],
  ),
  make(
    'renewal-coming',
    'Sales',
    'Talk before something runs out',
    'When something a customer has from you is about to run out or needs renewing, you get a task to ring them.',
    'asset.renewal_due',
    [task('Ring {{firstName}} about renewing {{trigger.name}}', 0)],
  ),

  // ---- Marketing ----
  make(
    'clicked-not-replied',
    'Marketing',
    'Ring people who click your emails',
    'Someone clicks a link in your email and does not get in touch within two days: you get a task to ring them.',
    'email.clicked',
    [days(2), task('Ring {{firstName}}: they clicked a link in your email')],
    ['email.replied', 'form.submitted', 'booking.created', 'order.created'],
  ),
  make(
    'event-thanks',
    'Marketing',
    'After your event',
    'People who came to your event get asked how it was, and you get a task to follow up.',
    'event.attended',
    [days(1), { do: 'send_survey', with: { survey: 'nps' } }, task('Follow up with {{firstName}}')],
  ),
  make(
    'event-missed',
    'Marketing',
    'People who missed your event',
    'Someone signed up but did not come: you get a task to send them what they missed.',
    'event.missed',
    [task('Send {{firstName}} what they missed at the event', 1)],
  ),
  make(
    'left-list',
    'Marketing',
    'Respect people who unsubscribe',
    'When someone stops your emails, they leave your other automations and the reason to stay away is noted.',
    'email.unsubscribed',
    [
      { do: 'stop_automations', with: {} },
      { do: 'add_note', with: { text: 'Does not want marketing emails any more.' } },
    ],
  ),
  make(
    'bad-address',
    'Marketing',
    'Fix bad email addresses',
    'An email that could not be delivered gives you a task to ask for a working address.',
    'email.bounced',
    [task('Find a working email address for {{fullName}}', 2)],
  ),
  make(
    'hot-lead',
    'Marketing',
    'Hand hot leads to sales',
    'When someone’s score goes above 50, they get an owner and a call for today.',
    'contact.score_changed',
    [
      {
        choose: '{{trigger.to}}',
        paths: [
          {
            when: 'more_than',
            is: '50',
            steps: [{ do: 'assign_owner' }, task('Call {{fullName}}: a hot lead', 0, 'high')],
          },
        ],
      },
    ],
  ),
  make(
    'happy-customers',
    'Marketing',
    'Ask happy customers to recommend you',
    'A survey score of 9 or 10 gives you a task to ask for a review or a recommendation.',
    'survey.answered',
    [
      {
        choose: '{{trigger.score}}',
        paths: [
          {
            when: 'more_than',
            is: '8',
            steps: [task('Ask {{firstName}} for a review: they scored you {{trigger.score}}', 1)],
          },
        ],
      },
    ],
  ),

  // ---- Service ----
  make(
    'new-customer',
    'Service',
    'Welcome new customers',
    'The first weeks after a sale: a hello, a check after a week, and a survey after a month.',
    'deal.won',
    [
      task('Say hello to {{firstName}} and tell them what happens next', 1),
      days(7),
      task('Ask {{firstName}} if everything is going well'),
      days(23),
      { do: 'send_survey', with: { survey: 'csat' } },
    ],
  ),
  make(
    'portal-request',
    'Service',
    'Pick up portal requests',
    'When a customer asks for something in their portal, the team hears about it and there is a task for today.',
    'portal.request',
    [tell('{{fullName}} asked for something in the portal'), task('Answer {{fullName}}’s request')],
  ),
  make(
    'portal-file',
    'Service',
    'Look at files customers send',
    'A file sent through the customer portal becomes a task to look at it.',
    'portal.file',
    [task('Look at the file {{fullName}} sent')],
  ),
  make(
    'missed-text',
    'Service',
    'Answer text messages',
    'A text message from a customer becomes a task if you have not answered within an hour.',
    'sms.received',
    [{ wait: { hours: 1 } }, task('Answer {{fullName}}’s text message')],
    ['sms.sent'],
  ),
  make(
    'complaint-emails',
    'Service',
    'Catch complaints in email',
    'The local AI reads replies; a complaint opens an urgent ticket.',
    'email.replied',
    [
      {
        do: 'ai_sort',
        with: { text: '{{trigger.text}}', categories: ['Complaint', 'Question', 'Other'] },
      },
      {
        choose: '{{steps.s1.category}}',
        paths: [
          {
            when: 'equals',
            is: 'Complaint',
            steps: [
              {
                do: 'create_ticket',
                with: { subject: 'Complaint from {{fullName}}', priority: 'urgent' },
              },
            ],
          },
        ],
      },
    ],
  ),
  make(
    'solved-check',
    'Service',
    'Ask after a ticket is solved',
    'A day after a ticket is solved, the customer is asked how happy they are.',
    'ticket.solved',
    [days(1), { do: 'send_survey', with: { survey: 'csat' } }],
    ['ticket.created'],
  ),

  // ---- Money ----
  make(
    'accepted-quote',
    'Money',
    'Invoice accepted quotes',
    'An accepted quote becomes an invoice and is emailed to the customer straight away.',
    'quote.accepted',
    [{ do: 'invoice_accepted_quote', with: { send: true, dueDays: 14 } }],
  ),
  make(
    'thank-payer',
    'Money',
    'Thank people who pay',
    'A paid invoice makes the person a customer and gives you a task to say thank you.',
    'invoice.paid',
    [
      { do: 'update_contact', with: { lifecycleStage: 'customer' } },
      task('Thank {{firstName}} for paying', 1),
    ],
  ),
  make(
    'late-twice',
    'Money',
    'Step in when a late fee is added',
    'When a late fee is added to an invoice, someone rings the customer before it gets worse.',
    'invoice.late_fee',
    [task('Ring {{fullName}} about the late invoice', 0, 'high')],
    ['invoice.paid'],
  ),
  make(
    'refund-check',
    'Money',
    'Find out why money went back',
    'A refund gives you a task to ask what went wrong.',
    'payment.refunded',
    [task('Ask {{firstName}} what went wrong: they got a refund', 1)],
  ),
  make(
    'subscription-ended',
    'Money',
    'When a subscription is cancelled',
    'The team hears about it, and you get a task to ask why and offer another plan.',
    'subscription.cancelled',
    [
      tell('{{fullName}} cancelled their subscription'),
      task('Ask {{firstName}} why they cancelled', 1),
    ],
    ['subscription.created'],
  ),
  make(
    'new-order',
    'Money',
    'Get new orders ready',
    'A new order becomes a task to prepare it, and you check two weeks later that all is well.',
    'order.created',
    [
      task('Prepare the order for {{fullName}}'),
      days(14),
      task('Ask {{firstName}} if the order was right'),
    ],
  ),
  make(
    'visit-invoice',
    'Visits',
    'Invoice finished visits',
    'When a visit is finished, its products and time become an invoice and are emailed to the customer.',
    'visit.done',
    [{ do: 'invoice_visit', with: { send: true } }],
  ),
  make(
    'visit-again',
    'Visits',
    'Plan the yearly visit',
    'A year after a finished visit the next one is on the calendar, and you get a task a month before to agree a time.',
    'visit.done',
    [
      { do: 'plan_visit', with: { title: 'Yearly visit to {{fullName}}', inDays: 365 } },
      days(335),
      task('Agree a time with {{fullName}} for the yearly visit'),
    ],
  ),
  make(
    'visit-check',
    'Visits',
    'Check that all is well after a visit',
    'Two days after a visit you get a task to ask the customer if everything works.',
    'visit.done',
    [days(2), task('Ask {{firstName}} if everything is well after the visit')],
  ),
];

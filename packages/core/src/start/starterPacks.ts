import type { FieldType, ObjectType } from '../crm/customFields.js';
import type { PipelineInput } from '../crm/pipelines.js';
import type { Recipe } from '../ai/recipes.js';

/** Sets of fields, stages, emails and automations for different trades (see packs.ts). */
export interface StarterPack {
  id: string;
  name: string;
  /** Whom it is for. */
  text: string;
  fields: {
    objectType: ObjectType;
    key: string;
    label: string;
    type: FieldType;
    options?: string[];
  }[];
  pipeline: PipelineInput;
  templates: { name: string; subject: string; body: string; kind: 'marketing' | 'transactional' }[];
  /** `{{template:Name}}` stands for the pack's own email of that name. */
  automations: (Recipe & { text: string })[];
}

const won = (name: string) => ({ name, outcome: 'won' as const });
const lost = (name: string) => ({ name, outcome: 'lost' as const });
const email = (name: string) => ({
  do: 'send_email',
  with: { templateId: `{{template:${name}}}` },
});
const task = (title: string, dueInDays: number) => ({
  do: 'create_task',
  with: { title, dueInDays },
});
const HI = 'Hi {{firstName | there}},\n\n';
const BYE = '\n\n{{business.name}}';

export const STARTER_PACKS: readonly StarterPack[] = [
  {
    id: 'trades',
    name: 'Trades and repairs',
    text: 'Plumbers, electricians, builders, gardeners and cleaners: from the first call to the finished job.',
    fields: [
      {
        objectType: 'contact',
        key: 'property_type',
        label: 'Kind of property',
        type: 'select',
        options: ['House', 'Flat', 'Shop or office', 'Other'],
      },
      { objectType: 'deal', key: 'job_address', label: 'Job address', type: 'text' },
      { objectType: 'deal', key: 'site_visit', label: 'Site visit on', type: 'date' },
      { objectType: 'deal', key: 'job_start', label: 'Work starts on', type: 'date' },
    ],
    pipeline: {
      name: 'Jobs',
      stages: [
        { name: 'New enquiry' },
        { name: 'Site visit' },
        { name: 'Quote sent' },
        won('Job agreed'),
        lost('Not going ahead'),
      ],
    },
    templates: [
      {
        name: 'Trades: thanks for asking',
        kind: 'transactional',
        subject: 'We got your question',
        body: `${HI}Thank you for getting in touch. We will call you to talk about the job and find a time to come and look.\n\nIf you have photos, just reply to this email with them.${BYE}`,
      },
      {
        name: 'Trades: how did we do?',
        kind: 'marketing',
        subject: 'Is everything working as it should?',
        body: `${HI}Thank you for choosing us. If anything is not right with the work, reply to this email and we will sort it out.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Trades: answer a new enquiry',
        text: 'When someone fills in a form: send “thanks for asking”, and make a task to call them today.',
        startWhen: 'form.submitted',
        steps: [email('Trades: thanks for asking'), task('Call {{fullName}} about the job', 0)],
      },
      {
        name: 'Trades: look back after a job',
        text: 'When a deal is won: wait 14 days, then send “how did we do?”.',
        startWhen: 'deal.won',
        steps: [{ wait: { days: 14 } }, email('Trades: how did we do?')],
      },
    ],
  },
  {
    id: 'salon',
    name: 'Hair, beauty and wellness',
    text: 'Salons, barbers, nail and massage studios: regular visits, and people you have not seen for a while.',
    fields: [
      { objectType: 'contact', key: 'preferred_stylist', label: 'Likes to see', type: 'text' },
      { objectType: 'contact', key: 'last_service', label: 'Last treatment', type: 'text' },
      { objectType: 'contact', key: 'birthday', label: 'Birthday', type: 'date' },
    ],
    pipeline: {
      name: 'Packages and events',
      stages: [
        { name: 'Asked' },
        { name: 'Trial booked' },
        { name: 'Offer sent' },
        won('Booked'),
        lost('Not booked'),
      ],
    },
    templates: [
      {
        name: 'Salon: time for your next visit',
        kind: 'marketing',
        subject: 'Time for your next visit?',
        body: `${HI}It has been a few weeks since we saw you. Reply to this email and we will find a time that suits you.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Salon: invite them back',
        text: 'When someone books: wait 6 weeks, then invite them back. It stops when they book again.',
        startWhen: 'booking.created',
        steps: [{ wait: { days: 42 } }, email('Salon: time for your next visit')],
        stopWhen: ['booking.created'],
      },
      {
        name: 'Salon: call after a cancelled visit',
        text: 'When a booking is cancelled: make a task for tomorrow to offer another time.',
        startWhen: 'booking.cancelled',
        steps: [task('Offer {{fullName}} another time', 1)],
      },
    ],
  },
  {
    id: 'studio',
    name: 'Consultants and agencies',
    text: 'Designers, accountants, marketing and IT people: a first talk, a proposal, and work that comes back every month.',
    fields: [
      {
        objectType: 'company',
        key: 'found_us',
        label: 'How they found us',
        type: 'select',
        options: ['Someone told them', 'Search', 'Social media', 'Event', 'Other'],
      },
      {
        objectType: 'deal',
        key: 'budget_range',
        label: 'Budget',
        type: 'select',
        options: ['Small', 'Medium', 'Large', 'Not said'],
      },
      { objectType: 'deal', key: 'decision_by', label: 'They decide by', type: 'date' },
    ],
    pipeline: {
      name: 'New clients',
      stages: [
        { name: 'First contact' },
        { name: 'First talk' },
        { name: 'Proposal sent' },
        { name: 'Talking terms' },
        won('Signed'),
        lost('Lost'),
      ],
    },
    templates: [
      {
        name: 'Studio: after our first talk',
        kind: 'transactional',
        subject: 'Good to talk to you',
        body: `${HI}Thank you for your time. We will send you a proposal with what we talked about. If you thought of anything since, reply to this email.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Studio: follow up a proposal',
        text: 'When you send a quote: wait 4 days, then make a task to ask about it. It stops when they answer.',
        startWhen: 'quote.sent',
        steps: [{ wait: { days: 4 } }, task('Ask {{fullName}} about the proposal', 0)],
        stopWhen: ['quote.accepted', 'quote.declined'],
      },
      {
        name: 'Studio: start with a new client',
        text: 'When a deal is won: make tasks to plan the first meeting and set up the project.',
        startWhen: 'deal.won',
        steps: [
          task('Plan the first meeting with {{fullName}}', 1),
          task('Set up the project for {{fullName}}', 2),
        ],
      },
    ],
  },
  {
    id: 'property',
    name: 'Property and letting',
    text: 'Estate and letting agents: what people look for, viewings and offers.',
    fields: [
      {
        objectType: 'contact',
        key: 'looking_to',
        label: 'Wants to',
        type: 'select',
        options: ['Buy', 'Sell', 'Rent', 'Let'],
      },
      { objectType: 'contact', key: 'areas_wanted', label: 'Areas they like', type: 'text' },
      { objectType: 'contact', key: 'bedrooms_wanted', label: 'Bedrooms wanted', type: 'number' },
      { objectType: 'deal', key: 'property_address', label: 'Property address', type: 'text' },
    ],
    pipeline: {
      name: 'Sales and lettings',
      stages: [
        { name: 'Enquiry' },
        { name: 'Viewing booked' },
        { name: 'Viewed' },
        { name: 'Offer made' },
        won('Completed'),
        lost('Fell through'),
      ],
    },
    templates: [
      {
        name: 'Property: after a viewing',
        kind: 'transactional',
        subject: 'What did you think?',
        body: `${HI}Thank you for coming to see the property. What did you like, and what not? Your answer helps us find the right one.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Property: ask after a viewing',
        text: 'When a viewing is booked: make a task to ask what they thought, 2 days later.',
        startWhen: 'booking.created',
        steps: [task('Ask {{fullName}} what they thought of the viewing', 2)],
      },
    ],
  },
  {
    id: 'catering',
    name: 'Catering and events',
    text: 'Caterers, venues, florists and photographers: a date, a number of guests, and everything before the day.',
    fields: [
      { objectType: 'deal', key: 'event_date', label: 'Day of the event', type: 'date' },
      { objectType: 'deal', key: 'guests', label: 'Number of guests', type: 'number' },
      {
        objectType: 'deal',
        key: 'event_kind',
        label: 'Kind of event',
        type: 'select',
        options: ['Wedding', 'Birthday', 'Business', 'Other'],
      },
      { objectType: 'deal', key: 'event_place', label: 'Place', type: 'text' },
    ],
    pipeline: {
      name: 'Event bookings',
      stages: [
        { name: 'Enquiry' },
        { name: 'Tasting or visit' },
        { name: 'Quote sent' },
        { name: 'Date held' },
        won('Booked'),
        lost('Not booked'),
      ],
    },
    templates: [
      {
        name: 'Events: thank you for asking',
        kind: 'transactional',
        subject: 'Your event',
        body: `${HI}Thank you for thinking of us. So that we can make you a good offer, please reply with the date, the place and about how many guests you expect.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Events: answer a new enquiry',
        text: 'When someone fills in a form: send “thank you for asking”, and make a task to check the date.',
        startWhen: 'form.submitted',
        steps: [
          email('Events: thank you for asking'),
          task('Check if the date is free for {{fullName}}', 1),
        ],
      },
      {
        name: 'Events: get ready',
        text: 'When a deal is won: make tasks to agree the final plan and send the invoice.',
        startWhen: 'deal.won',
        steps: [
          task('Agree the final plan with {{fullName}}', 7),
          task('Send {{fullName}} the invoice', 1),
        ],
      },
    ],
  },
  {
    id: 'lessons',
    name: 'Lessons, clubs and gyms',
    text: 'Tutors, music and language schools, gyms and clubs: a trial first, then members who stay.',
    fields: [
      {
        objectType: 'contact',
        key: 'member_level',
        label: 'Level',
        type: 'select',
        options: ['Beginner', 'Some experience', 'Advanced'],
      },
      { objectType: 'contact', key: 'member_since', label: 'Member since', type: 'date' },
      {
        objectType: 'contact',
        key: 'wants_to_learn',
        label: 'What they want to learn',
        type: 'text',
      },
    ],
    pipeline: {
      name: 'New members',
      stages: [
        { name: 'Interested' },
        { name: 'Trial booked' },
        { name: 'Trial done' },
        won('Joined'),
        lost('Did not join'),
      ],
    },
    templates: [
      {
        name: 'Lessons: how was your trial?',
        kind: 'transactional',
        subject: 'How was your trial?',
        body: `${HI}Thank you for trying a lesson with us. How was it? If you have questions about joining, reply to this email.${BYE}`,
      },
    ],
    automations: [
      {
        name: 'Lessons: after a trial',
        text: 'When a trial is booked: make a task to ask how it went, 3 days later.',
        startWhen: 'booking.created',
        steps: [task('Ask {{fullName}} how the trial went', 3)],
      },
      {
        name: 'Lessons: welcome a member',
        text: 'When a deal is won: mark them as a customer, and make a task to call after a month.',
        startWhen: 'deal.won',
        steps: [
          { do: 'update_contact', with: { lifecycleStage: 'customer' } },
          task('Call {{fullName}} after their first month', 30),
        ],
      },
    ],
  },
];

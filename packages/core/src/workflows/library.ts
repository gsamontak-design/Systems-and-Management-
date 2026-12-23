import type { Ctx } from '../crm/context.js';
import { describeRecipe, recipeNeeds, type Recipe } from '../ai/recipes.js';
import type { ActionRegistry } from './actions.js';
import { MORE_READY_MADE } from './libraryMore.js';

/**
 * Ready-made automations (like HubSpot's workflow templates or n8n's template library):
 * common jobs for a small business, ready to open on the canvas, change and turn on.
 */
export interface ReadyMade {
  id: string;
  /** Sales, Marketing, Service or Money. */
  area: string;
  recipe: Recipe;
  /** Why someone would want it. */
  why: string;
}

export const READY_MADE: readonly ReadyMade[] = [
  {
    id: 'welcome-leads',
    area: 'Sales',
    why: 'Every form enquiry becomes a lead with an owner and a call booked for tomorrow.',
    recipe: {
      name: 'Welcome new leads',
      startWhen: 'form.submitted',
      steps: [
        { do: 'update_contact', with: { lifecycleStage: 'lead' } },
        { do: 'assign_owner' },
        {
          do: 'create_task',
          with: { title: 'Call {{firstName}} about their enquiry', dueInDays: 1 },
        },
      ],
    },
  },
  {
    id: 'sales-sequence',
    area: 'Sales',
    why: 'A sales sequence: an intro, a call and a last check-in over a week, stopping as soon as they reply or book.',
    recipe: {
      name: 'Sales follow-up sequence',
      startWhen: 'manual',
      steps: [
        { do: 'create_task', with: { title: 'Email {{firstName}} an introduction', dueInDays: 0 } },
        { wait: { days: 3 } },
        { do: 'create_task', with: { title: 'Call {{firstName}}', dueInDays: 0 } },
        { wait: { days: 4 } },
        { do: 'create_task', with: { title: 'Send {{firstName}} a last check-in', dueInDays: 0 } },
      ],
      stopWhen: ['email.replied', 'booking.created', 'deal.created'],
    },
  },
  {
    id: 'sort-chats',
    area: 'Service',
    why: 'The local AI reads each website chat: sales chats get a deal, problems get a ticket.',
    recipe: {
      name: 'Sort website chats with AI',
      startWhen: 'chat.received',
      steps: [
        {
          do: 'ai_sort',
          with: { text: '{{trigger.text}}', categories: ['Buying', 'Problem', 'Other'] },
        },
        {
          choose: '{{steps.s1.category}}',
          paths: [
            {
              when: 'equals',
              is: 'Buying',
              steps: [{ do: 'create_deal', with: { name: 'Chat enquiry from {{fullName}}' } }],
            },
            {
              when: 'equals',
              is: 'Problem',
              steps: [{ do: 'create_ticket', with: { subject: 'Chat problem from {{fullName}}' } }],
            },
          ],
          otherwise: [{ do: 'create_task', with: { title: 'Answer {{firstName}}’s chat' } }],
        },
      ],
    },
  },
  {
    id: 'summarise-replies',
    area: 'Sales',
    why: 'When someone answers an email, the team gets a one-line summary of what they said.',
    recipe: {
      name: 'Summarise email replies',
      startWhen: 'email.replied',
      steps: [
        { do: 'ai_summarise', with: { text: '{{trigger.text}}', maxWords: 25 } },
        { do: 'notify_team', with: { message: '{{fullName}} replied: {{steps.s1.summary}}' } },
      ],
    },
  },
  {
    id: 'chase-quotes',
    area: 'Sales',
    why: 'A reminder to chase a quote that has had no answer for three days.',
    recipe: {
      name: 'Chase quotes',
      startWhen: 'quote.sent',
      steps: [
        { wait: { days: 3 } },
        {
          do: 'create_task',
          with: { title: 'Chase {{firstName}} about their quote', dueInDays: 0 },
        },
      ],
      stopWhen: ['quote.accepted', 'quote.declined'],
    },
  },
  {
    id: 'won-deal',
    area: 'Sales',
    why: 'When a deal is won, the person becomes a customer, leaves any sales sequence, and the team hears about it.',
    recipe: {
      name: 'Celebrate won deals',
      startWhen: 'deal.won',
      steps: [
        { do: 'update_contact', with: { lifecycleStage: 'customer' } },
        { do: 'stop_automations', with: {} },
        { do: 'notify_team', with: { message: 'We won a deal with {{fullName}}!' } },
      ],
    },
  },
  {
    id: 'feedback-after-booking',
    area: 'Service',
    why: 'Two days after an appointment, ask how happy they were.',
    recipe: {
      name: 'Feedback after a booking',
      startWhen: 'booking.created',
      steps: [{ wait: { days: 2 } }, { do: 'send_survey', with: { survey: 'csat' } }],
    },
  },
  {
    id: 'unhappy-customers',
    area: 'Service',
    why: 'A low survey score opens an urgent ticket so someone puts it right.',
    recipe: {
      name: 'Look after unhappy customers',
      startWhen: 'survey.answered',
      steps: [
        {
          choose: '{{trigger.score}}',
          paths: [
            {
              when: 'less_than',
              is: '3',
              steps: [
                {
                  do: 'create_ticket',
                  with: {
                    subject: '{{fullName}} is unhappy ({{trigger.score}})',
                    priority: 'urgent',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    id: 'overdue-invoices',
    area: 'Money',
    why: 'Overdue invoices get a reminder email, then a phone call a week later if still unpaid.',
    recipe: {
      name: 'Chase overdue invoices',
      startWhen: 'invoice.overdue',
      steps: [
        { do: 'remind_unpaid_invoices' },
        { wait: { days: 7 } },
        { do: 'create_task', with: { title: 'Call {{firstName}} about an unpaid invoice' } },
      ],
      stopWhen: ['invoice.paid'],
    },
  },
  {
    id: 'missed-sla',
    area: 'Service',
    why: 'Tells the team when a ticket has waited too long for an answer.',
    recipe: {
      name: 'Alert on late tickets',
      startWhen: 'ticket.sla_breached',
      steps: [{ do: 'notify_team', with: { message: 'A ticket from {{fullName}} is overdue' } }],
    },
  },
  ...MORE_READY_MADE,
];

/** The ready-made automations this workspace has the steps for, with what to set up first. */
export function readyMade(
  ctx: Ctx,
  registry: ActionRegistry,
): (ReadyMade & { says: string; needs: string[] })[] {
  return READY_MADE.filter((r) => usesKnownSteps(r.recipe, registry)).map((r) => ({
    ...r,
    says: describeRecipe(r.recipe, registry),
    needs: recipeNeeds(ctx, r.recipe, registry),
  }));
}

function usesKnownSteps(recipe: Recipe, registry: ActionRegistry): boolean {
  const names = JSON.stringify(recipe.steps).match(/"do":"([a-z_]+)"/g) ?? [];
  return names.every((n) => registry.get(n.slice(6, -1)) !== undefined);
}

import type { Ctx } from '../crm/context.js';
import { listContacts, type LifecycleStage } from '../crm/contacts.js';
import { listDeals } from '../crm/deals.js';
import { listTasks } from '../crm/activities.js';
import { formatMoney } from '../revenue/money.js';
import { businessDate, formatDate } from '../revenue/documents.js';

/**
 * Everyday questions the records answer by themselves, so nobody waits for the AI to read them
 * out. Only when the whole question is one of these, and only when the answer is certain:
 * anything else (another word, a name that fits two people) is left to the AI.
 * shortcut: English questions only, add patterns when people ask these in other languages.
 */
export interface QuickAnswer {
  reply: string;
  /** What was read, as the AI's own lookup would show it. */
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

const MOST = 20;

const START =
  /^(?:(?:hi|hey|hello)(?: sam)?[, ]+)?(?:please )?(?:(?:can|could) you )?(?:please )?(?:tell me|show me|show|list|give me)? ?/;
const OVERDUE =
  /^(?:(?:what|which(?: ones)?)(?:'s| is| are)? |what do (?:i|we) have |is there anything |anything |(?:all |my |our |the )*)?(?:(?:tasks?|to-?dos?|jobs) (?:is |are |that are )?)?overdue(?: (?:tasks?|to-?dos?|jobs))?(?: right now| now| today)?$/;
const COUNT =
  /^how many (contacts|people|customers|leads|subscribers|opportunities|open deals|deals (?:are|do (?:i|we) have) open)(?: (?:do (?:i|we) have|are there|have (?:i|we) got))?(?: right now| now| in (?:sam|total))?$/;
const DEALS =
  /^(?:(?:what|which) deals (?:are|do (?:i|we) have) (?:still )?open|(?:what are )?(?:all |my |our |the )*open deals)(?: right now| now)?$/;
const DETAIL = '(phone(?: number)?|(?:tele|mobile )?phone number|number|e-?mail(?: address)?)';
const OF = new RegExp(`^(?:what(?:'s| is) )?(?:the )?${DETAIL} (?:of|for) (.+)$`);
const WHOSE = new RegExp(`^(?:what(?:'s| is) )?(.+?)'s? ${DETAIL}$`);

const STAGE_OF: Record<string, LifecycleStage | null> = {
  contacts: null,
  people: null,
  customers: 'customer',
  leads: 'lead',
  subscribers: 'subscriber',
  opportunities: 'opportunity',
};
const ONE: Record<string, string> = { people: 'person', opportunities: 'opportunity' };

const several = (n: number, word: string) =>
  `${n.toLocaleString('en')} ${n === 1 ? (ONE[word] ?? word.replace(/s$/, '')) : word}`;

const day = (ctx: Ctx, at: string) =>
  formatDate(at.length === 10 ? at : businessDate(ctx, new Date(at)));

/** "the first 20 of them" when there are more than fit in an answer. */
const lines = (head: string, items: string[], more: boolean) =>
  `${head}\n${items.map((i) => `- ${i}`).join('\n')}${more ? `\nThese are the first ${String(items.length)}; SAM has more.` : ''}`;

function overdue(ctx: Ctx): QuickAnswer {
  const page = listTasks(ctx, {
    limit: MOST,
    status: 'open',
    dueBefore: ctx.now().toISOString(),
  });
  const tasks = page.items.map((t) => ({ title: t.title, due: t.dueAt }));
  const more = page.nextCursor !== null;
  return {
    tool: 'list_tasks',
    args: { overdue: true },
    result: { tasks },
    reply:
      tasks.length === 0
        ? 'No to-dos are overdue.'
        : lines(
            more ? 'These to-dos are overdue:' : `${several(tasks.length, 'to-dos')} overdue:`,
            tasks.map((t) => `${t.title}${t.due === null ? '' : ` (due ${day(ctx, t.due)})`}`),
            more,
          ),
  };
}

function count(ctx: Ctx, word: string): QuickAnswer {
  const stage = STAGE_OF[word] ?? null;
  const n = ctx.db
    .prepare(
      'SELECT count(*) FROM contacts WHERE archived_at IS NULL AND (? IS NULL OR lifecycle_stage = ?)',
    )
    .pluck()
    .get(stage, stage) as number;
  return {
    tool: 'business_numbers',
    args: { count: 'contacts', ...(stage === null ? {} : { stage }) },
    result: { count: n },
    reply: `You have ${several(n, word)}${stage === null ? ' in SAM' : ` (contacts at the stage “${stage}”)`}.`,
  };
}

function openDeals(ctx: Ctx, onlyCount: boolean): QuickAnswer {
  const n = ctx.db
    .prepare(
      `SELECT count(*) FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id
       WHERE d.archived_at IS NULL AND s.outcome = 'open'`,
    )
    .pluck()
    .get() as number;
  const deals = onlyCount
    ? []
    : listDeals(ctx, { outcome: 'open', limit: MOST }).items.map((d) => ({
        name: d.name,
        amount: d.amountCents === null ? null : formatMoney(d.amountCents, d.currency),
        close: d.closeDate,
      }));
  const head =
    n === 0 ? 'No deals are open.' : `${several(n, 'deals')} ${n === 1 ? 'is' : 'are'} open`;
  return {
    tool: 'business_numbers',
    args: { count: 'deals', status: 'open' },
    result: { count: n, deals },
    reply:
      n === 0
        ? head
        : deals.length === 0
          ? `${head}.`
          : lines(
              `${head}:`,
              deals.map(
                (d) =>
                  `${d.name}${d.amount === null ? '' : `, ${d.amount}`}${d.close === null ? '' : `, expected to close ${day(ctx, d.close)}`}`,
              ),
              n > deals.length,
            ),
  };
}

/** The phone number or email address of the one person with exactly this name. */
function detail(ctx: Ctx, name: string, what: string): QuickAnswer | null {
  const wanted = name.trim();
  if (wanted.length < 2 || wanted.length > 100) return null;
  const page = listContacts(ctx, { search: wanted, limit: MOST });
  const fullName = (c: (typeof page.items)[number]) =>
    [c.firstName, c.lastName].filter((x) => x !== null).join(' ');
  // Someone else who shares part of the name could be meant too: the AI asks then.
  const who = page.items.filter((c) =>
    ` ${fullName(c).toLowerCase()} `.includes(` ${wanted.toLowerCase()} `),
  );
  const c = who[0];
  if (c === undefined || who.length > 1 || page.nextCursor !== null) return null;
  const mail = what.includes('mail');
  const value = mail ? c.email : c.phone;
  const label = mail ? 'email address' : 'phone number';
  return {
    tool: 'find_contacts',
    args: { search: fullName(c) },
    result: { contacts: [{ name: fullName(c), [mail ? 'email' : 'phone']: value }] },
    reply:
      value === null
        ? `SAM has no ${label} for ${fullName(c)}.`
        : `The ${label} of ${fullName(c)} is ${value}.`,
  };
}

/** The answer from the records alone, or null when the AI has to think about it. */
export function quickAnswer(ctx: Ctx, question: string): QuickAnswer | null {
  if (question.length > 160) return null;
  const q = question
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:,? please)?[\s?.!]*$/, '')
    .replace(START, '');
  if (OVERDUE.test(q)) return overdue(ctx);
  if (DEALS.test(q)) return openDeals(ctx, false);
  const counted = COUNT.exec(q)?.[1];
  if (counted !== undefined) {
    return counted.includes('deals') ? openDeals(ctx, true) : count(ctx, counted);
  }
  const of = OF.exec(q);
  if (of !== null) return detail(ctx, of[2] ?? '', of[1] ?? '');
  const whose = WHOSE.exec(q);
  return whose === null ? null : detail(ctx, whose[1] ?? '', whose[2] ?? '');
}

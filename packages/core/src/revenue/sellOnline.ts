import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { createForm, findForm, type FormInput } from '../forms/forms.js';
import { createLandingPage, listLandingPages, setLandingPagePublished } from '../forms/pages.js';
import { marketingApprovalOn } from '../marketing/contentApprovals.js';
import { defaultCurrency, formatMoney } from './money.js';
import { getOffer, type Offer } from './offers.js';
import { setOnlinePrice } from './onlinePay.js';

/** Makes the page an offer is bought on: a form with its price. Paying there completes the sale. */
export function sellOnline(ctx: Ctx, offerId: string): Offer {
  const o = getOffer(ctx, offerId);
  if (!o.active) throw new SamError('CONFLICT', `“${o.name}” is not sold any more`);
  if (o.currency !== defaultCurrency(ctx)) {
    throw new SamError('CONFLICT', 'This offer is in another currency than your business. Make a new one.'); // prettier-ignore
  }
  return ctx.db.transaction(() => {
    let formId = o.formId;
    if (formId === null) {
      const slug = o.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); // prettier-ignore
      formId = `buy-${slug === '' ? 'offer' : slug}`;
      while (findForm(ctx, formId) !== null) formId = `${formId.slice(0, 50)}-${o.id.slice(-4)}`;
      createForm(ctx, { id: formId, name: `Buy: ${o.name}`.slice(0, 100), fields: fields(o), submitLabel: 'Go on to pay' }); // prettier-ignore
      ctx.db.prepare('UPDATE offers SET form_id = ? WHERE id = ?').run(formId, o.id);
    }
    setOnlinePrice(ctx, { formId }, o.priceCents / 100);
    putOnline(ctx, o, formId);
    return getOffer(ctx, o.id);
  })();
}

/** The page with the form on it. A page someone changed since keeps its words. */
function putOnline(ctx: Ctx, o: Offer, slug: string): void {
  const had = listLandingPages(ctx).find((p) => p.slug === slug);
  const price = formatMoney(o.priceCents, o.currency) + (o.unit === null ? '' : ` every ${o.unit}`);
  const visits = o.visits === 0 ? '' : ` ${String(o.visits)} visit${o.visits === 1 ? '' : 's'}${o.unit === null ? '' : ` each ${o.unit}`}.`; // prettier-ignore
  const page =
    had ??
    createLandingPage(ctx, {
      title: o.name,
      slug,
      blocks: [
        { type: 'heading', text: o.name },
        {
          type: 'text',
          text: `${price}.${visits}${o.validDays === null ? '' : ` Works for ${String(o.validDays)} days.`}`,
        },
        { type: 'form', formId: slug },
      ],
      accent: '#1d1d1f',
    });
  // With approvals on, an admin publishes it.
  if (!page.published && !marketingApprovalOn(ctx)) setLandingPagePublished(ctx, page.id, true);
}

/** The keys that settle() in onlinePay.ts reads for a gift card. */
const fields = (o: Offer): FormInput['fields'] => [
  {
    key: 'first_name',
    label: 'Your first name',
    type: 'text',
    required: true,
    saveTo: 'firstName',
  },
  { key: 'last_name', label: 'Your last name', type: 'text', saveTo: 'lastName' },
  { key: 'email', label: 'Your email', type: 'email', required: true, saveTo: 'email' },
  ...(o.kind === 'gift'
    ? ([
        { key: 'gift_name', label: 'Who is it for?', type: 'text' },
        { key: 'gift_email', label: 'Their email (or leave it empty, and we send it to you)', type: 'email' }, // prettier-ignore
        { key: 'gift_message', label: 'A message for them', type: 'textarea' },
        { key: 'gift_day', label: 'Send it on', type: 'date' },
      ] as FormInput['fields'])
    : []),
];

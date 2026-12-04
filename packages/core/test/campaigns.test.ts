import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import { subscribe } from '../src/channels/consent.js';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal } from '../src/crm/deals.js';
import { recordEvent } from '../src/events/events.js';
import { createForm, submitForm } from '../src/forms/forms.js';
import { recordPageView } from '../src/forms/pages.js';
import {
  campaignResults,
  createCampaign,
  deleteCampaign,
  getCampaign,
  listCampaigns,
  setCampaignWorkflow,
  updateCampaign,
} from '../src/marketing/campaigns.js';
import { createTrackingLink } from '../src/marketing/links.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain, enrollContact } from '../src/workflows/engine.js';
import { createWorkflow, deleteWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

describe('campaigns', () => {
  it('creates, changes and removes campaigns, with checks', () => {
    const ctx = makeCtx();
    const c = createCampaign(ctx, { name: 'Spring Sale 2027', costCents: 5000 });
    expect(c).toMatchObject({ tag: 'spring-sale-2027', costCents: 5000, workflowIds: [] });
    expect(getCampaign(ctx, 'spring-sale-2027').id).toBe(c.id);
    expect(() => createCampaign(ctx, { name: 'Spring Sale 2027' })).toThrow('already a campaign');
    expect(() => createCampaign(ctx, { name: 'Other', tag: 'Spring sale 2027' })).toThrow(
      'already uses the tag',
    );
    expect(() => createCampaign(ctx, { name: '!!!' })).toThrow('letters or numbers');
    expect(() =>
      createCampaign(ctx, { name: 'Bad', startsOn: '2027-03-02', endsOn: '2027-03-01' }),
    ).toThrow('ends before it starts');
    const u = updateCampaign(ctx, c.id, {
      startsOn: '2027-03-01',
      endsOn: '2027-03-31',
      notes: 'Flyers and posts',
    });
    expect(u).toMatchObject({
      name: 'Spring Sale 2027',
      startsOn: '2027-03-01',
      notes: 'Flyers and posts',
    });
    expect(updateCampaign(ctx, c.id, { startsOn: null }).startsOn).toBeNull();
    const two = createCampaign(ctx, { name: 'Autumn', startsOn: '2027-09-01' });
    expect(() => updateCampaign(ctx, two.id, { name: 'Spring Sale 2027' })).toThrow('already');
    expect(listCampaigns(ctx).map((x) => x.name)).toEqual(['Autumn', 'Spring Sale 2027']);
    deleteCampaign(ctx, two.id);
    expect(() => getCampaign(ctx, two.id)).toThrow('not found');
    expect(campaignResults(ctx, c.id)).toMatchObject({ people: 0, roi: -100, currency: 'USD' });
  });

  it('adds up visits, sign-ups, emails, people and won deals, and the return', async () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
      defaultCurrency: 'GBP',
    });
    const campaign = createCampaign(ctx, { name: 'Spring', costCents: 10_000 });
    createTrackingLink(ctx, {
      url: 'https://bloom.example/p/offer',
      source: 'instagram',
      medium: 'social',
      campaign: 'spring',
    });
    const at = ctx.now();
    recordPageView(
      ctx,
      { slug: 'offer', source: 'instagram', medium: 'social', campaign: 'spring' },
      at,
    );
    recordPageView(
      ctx,
      { slug: 'offer', source: 'instagram', medium: 'social', campaign: 'spring' },
      at,
    );
    recordPageView(ctx, { slug: 'offer', source: 'x', medium: 'social', campaign: 'other' }, at);
    createForm(ctx, {
      id: 'join',
      name: 'Join',
      fields: [{ key: 'email', label: 'Email', type: 'email', saveTo: 'email', required: true }],
    });
    submitForm(
      ctx,
      'join',
      { email: 'ann@mail.example', _utm_campaign: 'spring' },
      { key: 'k1', at },
    );
    submitForm(ctx, 'join', { email: 'zed@mail.example' }, { key: 'k2', at });

    // An email send in the campaign.
    const sent: OutgoingEmail[] = [];
    const transport: EmailTransport = {
      send: (e) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: e.messageId });
      },
    };
    const registry = registerEmailActions(builtInActions(), transport);
    const tpl = createTemplate(ctx, { name: 'Hi', subject: 'Hi', body: 'Hi', kind: 'marketing' });
    const wf = createWorkflow(ctx, registry, {
      name: 'Spring email',
      definition: {
        trigger: { type: 'manual' },
        entry: 's',
        nodes: [
          {
            id: 's',
            type: 'action',
            action: 'send_email',
            params: { templateId: tpl.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    expect(setCampaignWorkflow(ctx, campaign.id, wf.id, true).workflowIds).toEqual([wf.id]);
    setCampaignWorkflow(ctx, campaign.id, wf.id, true);
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const cy = createContact(ctx, { email: 'cy@mail.example' });
    for (const p of [bo, cy]) {
      subscribe(ctx, p.id, { channel: 'email', basis: 'consent', source: 'form' });
      enrollContact(ctx, wf.id, p.id);
    }
    await drain(ctx, registry);
    expect(sent).toHaveLength(2);
    recordEvent(ctx, {
      type: 'email.opened',
      anonymousId: 'x',
      source: 'tracking',
      properties: { messageId: sent[0]?.messageId },
    });

    // Bo buys after the email; Cy's deal is not won; someone outside buys too.
    ctx.advance(86_400_000);
    createDeal(ctx, { name: 'Cy', contactId: cy.id, amount: 90 });
    const won = (
      ctx.db.prepare("SELECT id FROM pipeline_stages WHERE outcome = 'won' LIMIT 1").get() as {
        id: string;
      }
    ).id;
    createDeal(ctx, { name: 'Bo wedding', contactId: bo.id, amount: 250, stageId: won });
    const out = createContact(ctx, { email: 'out@mail.example' });
    createDeal(ctx, { name: 'Out', contactId: out.id, amount: 500, stageId: won });

    expect(campaignResults(ctx, 'spring')).toEqual({
      links: 1,
      visits: 2,
      signUps: 1,
      emailsSent: 2,
      opened: 1,
      clicked: 0,
      people: 3,
      dealsWon: 1,
      revenueCents: 25_000,
      costCents: 10_000,
      roi: 150,
      currency: 'GBP',
    });
    expect(
      campaignResults(ctx, updateCampaign(ctx, campaign.id, { costCents: 0 }).id).roi,
    ).toBeNull();

    expect(setCampaignWorkflow(ctx, campaign.id, wf.id, false).workflowIds).toEqual([]);
    setCampaignWorkflow(ctx, campaign.id, wf.id, true);
    deleteWorkflow(ctx, wf.id);
    expect(getCampaign(ctx, campaign.id).workflowIds).toEqual([]);
  });
});

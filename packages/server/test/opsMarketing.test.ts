import { describe, expect, it } from 'vitest';
import {
  builtInActions,
  registerEmailActions,
  saveRelayConnection,
  saveSettings,
  subscribe,
  type OutgoingSms,
  tick,
  type EmailTransport,
  type OutgoingEmail,
} from '@sam/core';
import { owner } from './kit.js';

function fakeMail() {
  const sent: OutgoingEmail[] = [];
  const email: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: `p${String(sent.length)}` });
    },
  };
  const registry = registerEmailActions(builtInActions(), email);
  return { sent, email, registry };
}

describe('app API: marketing area', () => {
  it('email designer: pictures, brand kit and a test send', async () => {
    const mail = fakeMail();
    const { ok, call } = await owner({ channels: { email: mail.email } });
    const pic = await ok<{ id: string }>('addEmailPicture', {
      name: 'dot.gif',
      data: 'R0lGODlhAQABAAAAACwAAAAAAQABAAA=',
    });
    expect((await ok<{ url: string }>('emailPicture', { id: pic.id })).url).toMatch(
      /^data:image\/gif;base64,/,
    );
    const shown = await ok<{ html: string }>('renderEmail', { body: `![Dot](sam:${pic.id})` });
    expect(shown.html).toContain('src="data:image/gif;base64,');
    expect(await ok('brandKit')).toEqual({});
    await ok('saveBrandKit', { brand: { accent: '#0a84ff' } });
    expect(await ok('brandKit')).toEqual({ accent: '#0a84ff' });
    expect(
      await ok('sendTestEmail', { subject: 'Hi', body: 'Hello', to: 'sam@bloom.example' }),
    ).toEqual({ sentTo: 'sam@bloom.example' });
    expect(mail.sent[0]?.subject).toBe('[Test] Hi');
    const noMailbox = await owner();
    expect(
      (await noMailbox.call('sendTestEmail', { subject: 'Hi', body: 'x', to: 'a@b.example' }))
        .status,
    ).toBe(409);
    expect((await call('addEmailPicture', { name: 'x', data: 'aGk=' })).status).toBe(400);
  });

  it('emails: write, preview, send to one person and to a list', async () => {
    const mail = fakeMail();
    const { ok, call, ids, ctx } = await owner({
      channels: { email: mail.email },
      registry: mail.registry,
    });
    expect(await ok<string[]>('templateFields')).toContain('firstName');
    const shown = await ok<{ html: string }>('renderEmail', {
      body: '## Hi\n\n>> [Book](https://b.example)',
    });
    expect(shown.html).toContain('class="button"');
    expect(await ok('renderEmail', {})).toEqual({ html: '' });
    const t = await ok<{ id: string }>('createTemplate', {
      template: {
        name: 'Spring',
        subject: 'Hello {{firstName}}',
        body: 'Hi {{firstName | there}}',
        kind: 'transactional',
      },
    });
    expect(await ok('template', { id: t.id })).toMatchObject({ name: 'Spring' });
    await ok('updateTemplate', { id: t.id, patch: { subject: 'Hi {{firstName}}' } });
    const preview = await ok<{ subject: string; to: string }>('previewEmail', {
      templateId: t.id,
      contactId: ids.ann,
    });
    expect(preview).toMatchObject({ subject: 'Hi Ann', to: 'ann@lee.example' });
    const m = await ok<{ status: string }>('sendEmail', { templateId: t.id, contactId: ids.ann });
    expect(m.status).toBe('sent');
    expect(mail.sent).toHaveLength(1);
    expect(await ok<unknown[]>('messages', { contactId: ids.ann })).toHaveLength(1);
    expect(await ok('emailResults', { id: t.id })).toMatchObject({ sent: 1, opened: 0 });

    const seg = await ok<{ id: string }>('createSegment', {
      segment: { name: 'Everyone', filter: { all: [{ field: 'email', op: 'is_not_empty' }] } },
    });
    const camp = await ok<{ id: string }>('createCampaign', {
      campaign: { name: 'Spring', costCents: 1000 },
    });
    const run = await ok<{ enrolled: number; workflowId: string }>('sendCampaign', {
      templateId: t.id,
      segmentId: seg.id,
      campaignId: camp.id,
    });
    expect(run.enrolled).toBeGreaterThan(1);
    await tick(ctx, mail.registry);
    expect(mail.sent.length).toBe(1 + run.enrolled);
    const one = await ok<{ workflows: { id: string }[]; results: { emailsSent: number } }>(
      'campaign',
      { id: camp.id },
    );
    expect(one.workflows.map((w) => w.id)).toEqual([run.workflowId]);
    expect(one.results.emailsSent).toBe(run.enrolled);
    expect(await ok<{ results: { people: number } }[]>('campaigns')).toMatchObject([
      { results: { people: run.enrolled } },
    ]);
    await ok('updateCampaign', { id: camp.id, patch: { notes: 'Posters' } });
    await ok('setCampaignWorkflow', { id: camp.id, workflowId: run.workflowId, inCampaign: false });
    await ok('deleteCampaign', { id: camp.id });
    const empty = await ok<{ id: string }>('createSegment', {
      segment: {
        name: 'Nobody',
        filter: { all: [{ field: 'email', op: 'eq', value: 'no@no.example' }] },
      },
    });
    expect((await call('sendCampaign', { templateId: t.id, segmentId: empty.id })).status).toBe(
      400,
    );
    // Later, and with an A/B test of the subject line.
    const later = await ok<{ workflowId: string }>('sendCampaign', {
      templateId: t.id,
      segmentId: seg.id,
      sendAt: new Date(ctx.now().getTime() + 3_600_000).toISOString(),
      subjectB: 'Fresh tulips',
      testPercent: 40,
    });
    const flow = await ok<{ workflow: { definition: { entry: string; nodes: { id: string }[] } } }>(
      'workflow',
      { id: later.workflowId },
    );
    expect(flow.workflow.definition.entry).toBe('later');
    expect(flow.workflow.definition.nodes.map((n) => n.id)).toEqual([
      'later',
      'send',
      'a',
      'b',
      'wait',
      'winner',
    ]);
    const even = await ok<{ workflowId: string }>('sendCampaign', {
      templateId: t.id,
      segmentId: seg.id,
      subjectB: 'Fresh tulips',
      testPercent: 100,
    });
    const evenFlow = await ok<{ workflow: { definition: { nodes: { id: string }[] } } }>(
      'workflow',
      { id: even.workflowId },
    );
    expect(evenFlow.workflow.definition.nodes.map((n) => n.id)).toEqual(['send', 'a', 'b']);
    for (const bad of [
      { sendAt: new Date(ctx.now().getTime() - 60_000).toISOString() },
      { sendAt: new Date(ctx.now().getTime() + 90 * 86_400_000).toISOString() },
      { subjectB: 'x', testPercent: 15 },
      { surprise: true },
    ]) {
      expect(
        (await call('sendCampaign', { templateId: t.id, segmentId: seg.id, ...bad })).status,
      ).toBe(400);
    }
    // Email topics.
    const topic = await ok<{ key: string }>('createEmailTopic', { topic: { name: 'Offers' } });
    expect(await ok<unknown[]>('emailTopics')).toHaveLength(1);
    expect(
      await ok<{ wanted: boolean }[]>('saveContactTopics', { contactId: ids.ann, wanted: [] }),
    ).toEqual([expect.objectContaining({ key: topic.key, wanted: false })]);
    expect(await ok('contactTopics', { contactId: ids.ann })).toEqual([
      expect.objectContaining({ wanted: false }),
    ]);
    expect((await call('saveContactTopics', { contactId: ids.ann, wanted: 'x' })).status).toBe(400);
    await ok('deleteEmailTopic', { key: topic.key });
    await ok('deleteTemplate', { id: t.id });
  });

  it('sending needs a connected mailbox', async () => {
    const { ok, call, ids } = await owner();
    const t = await ok<{ id: string }>('createTemplate', {
      template: { name: 'X', subject: 'X', body: 'X' },
    });
    const r = await call('sendEmail', { templateId: t.id, contactId: ids.ann });
    expect(r.status).toBe(409);
    expect(r.body.error?.message).toContain('Connect your mailbox');
    expect((await call('sendSurvey', { contactId: ids.ann, survey: 'nps' })).status).toBe(409);
  });

  it('forms: create, show the code once there is a public address, edit, archive', async () => {
    const { ok, ctx } = await owner();
    const form = {
      id: 'newsletter',
      name: 'Newsletter',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
      consentLabel: 'Yes please',
    };
    await ok('createForm', { form });
    const before = await ok<{ address: string | null; embed: string | null }>('form', {
      id: 'newsletter',
    });
    expect(before).toMatchObject({ address: null, embed: null });
    saveSettings(ctx, { publicBaseUrl: 'https://bloom.example' });
    const after = await ok<{ address: string; embed: string }>('form', { id: 'newsletter' });
    expect(after.address).toBe('https://bloom.example/f/newsletter');
    expect(after.embed).toContain('<form');
    saveRelayConnection(ctx, {
      url: 'https://relay.example.workers.dev',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    expect((await ok<{ address: string }>('form', { id: 'newsletter' })).address).toContain(
      'relay.example.workers.dev',
    );
    await ok('updateForm', { id: 'newsletter', patch: { name: 'News' } });
    await ok('archiveForm', { id: 'newsletter', archived: true });
    expect(await ok<unknown[]>('forms')).toHaveLength(0);
    expect(await ok<unknown[]>('forms', { includeArchived: true })).toHaveLength(1);
  });

  it('landing pages: create, preview, publish (offline and with the relay), delete', async () => {
    const { ok, ctx } = await owner();
    const page = await ok<{ id: string; slug: string }>('createLandingPage', {
      page: {
        title: 'Spring Sale',
        blocks: [
          { type: 'heading', text: 'Spring Sale' },
          { type: 'button', label: 'Shop', url: 'https://bloom.example/shop' },
        ],
      },
    });
    expect(page.slug).toBe('spring-sale');
    const one = await ok<{ html: string; url: string | null; stats: { views: number } }>(
      'landingPage',
      {
        id: page.id,
      },
    );
    expect(one.html).toContain('Spring Sale');
    expect(one.url).toBeNull();
    expect(one).toHaveProperty('seo.score');
    const list = await ok<{ stats: { views: number } }[]>('landingPages');
    expect(list[0]?.stats.views).toBe(0);
    await ok('updateLandingPage', { id: page.id, patch: { description: 'Flowers' } });
    expect(await ok('publishLandingPage', { id: page.id, published: true })).toMatchObject({
      live: false,
    });
    saveRelayConnection(ctx, {
      url: 'https://relay.invalid',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'k'.repeat(32),
    });
    // The relay can't be reached here, so publishing reports the problem.
    expect(await ok('publishLandingPage', { id: page.id, published: true })).toMatchObject({
      live: false,
    });
    await ok('deleteLandingPage', { id: page.id });
  });

  it('surveys: results and sending', async () => {
    const mail = fakeMail();
    const { ok, call, ids, ctx } = await owner({ channels: { email: mail.email } });
    saveSettings(ctx, { publicBaseUrl: 'https://bloom.example' });
    const r = await ok<{ csat: { responses: number }; nps: { responses: number } }>(
      'surveyResults',
    );
    expect(r.csat.responses).toBe(0);
    await ok('subscribe', {
      contactId: ids.ann,
      subscription: { channel: 'email', basis: 'consent', source: 'test' },
    });
    const m = await ok<{ status: string }>('sendSurvey', { contactId: ids.ann, survey: 'csat' });
    expect(m.status).toBe('sent');
    expect(mail.sent).toHaveLength(1);
    expect((await call('sendSurvey', { contactId: ids.ann, survey: 'xyz' })).status).toBe(400);
  });

  it('texts: one person by SMS or WhatsApp, with consent and quiet hours', async () => {
    const sent: OutgoingSms[] = [];
    const sms = {
      send: (m: OutgoingSms) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: `s${String(sent.length)}` });
      },
    };
    const none = await owner();
    expect(
      (await none.call('sendText', { contactId: none.ids.ann, text: 'Hi' })).body.error?.message,
    ).toBe('Connect Twilio in Settings > Connections first');
    const { ok, call, ids, ctx } = await owner({ channels: { sms } });
    const m = await ok<{ status: string; channel: string }>('sendText', {
      contactId: ids.ann,
      text: 'Hi {{firstName}}, your flowers are ready',
      via: 'whatsapp',
    });
    expect(m).toMatchObject({ status: 'sent', channel: 'sms' });
    expect(sent[0]).toMatchObject({ text: 'Hi Ann, your flowers are ready', via: 'whatsapp' });
    const blocked = await ok<{ status: string }>('sendText', {
      contactId: ids.ann,
      text: 'Sale on!',
      marketing: true,
    });
    expect(blocked.status).toBe('suppressed');
    subscribe(ctx, ids.ann ?? '', { channel: 'sms', basis: 'consent', source: 'test' });
    const night = await call('sendText', { contactId: ids.ann, text: 'Sale on!', marketing: true });
    expect(night.body.error?.message).toMatch(/^It's night-time for your customers/);
    expect((await call('sendText', { contactId: ids.ann, text: '' })).status).toBe(400);
  });
});

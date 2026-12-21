import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import { subscribe } from '../src/channels/consent.js';
import { sendEmail, type EmailTransport, type OutgoingEmail } from '../src/channels/email.js';
import { createTemplate, updateTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import {
  createLandingPage,
  publishLandingPages,
  setLandingPagePublished,
  updateLandingPage,
} from '../src/forms/pages.js';
import { endPageTest, startPageTest } from '../src/forms/pageTests.js';
import {
  approveSubject,
  decideContentApproval,
  emailApprovalBlocker,
  getContentApproval,
  marketingApprovalOn,
  pendingContentApprovals,
  requestContentApproval,
  setMarketingApproval,
} from '../src/marketing/contentApprovals.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { saveSettings } from '../src/settings/settings.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import { enrollContact, tick } from '../src/workflows/engine.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const kim = createUser(
    { ...ctx, actor: actorFor(sam) },
    { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: PW },
  );
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  subscribe(ctx, ann.id, { channel: 'email', basis: 'consent', source: 'form' });
  const sent: OutgoingEmail[] = [];
  const mail: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p' });
    },
  };
  const t = createTemplate(ctx, { name: 'Spring', subject: 'Spring', body: 'Hi' });
  return { ctx, sam, kim, ann, mail, sent, t };
}

describe('approve before publishing: emails', () => {
  it('is off by default and only an admin switches it', async () => {
    const { ctx, sam, kim, ann, mail, t } = setup();
    expect(marketingApprovalOn(ctx)).toBe(false);
    expect(() => requestContentApproval(ctx, kim, 'email', t.id)).toThrow('turned off');
    expect(() => setMarketingApproval(ctx, kim, true)).toThrow('not allowed');
    expect(await sendEmail(ctx, mail, { contactId: ann.id, templateId: t.id })).toMatchObject({
      status: 'sent',
    });
    expect(setMarketingApproval(ctx, sam, true)).toEqual({ on: true });
    expect(setMarketingApproval(ctx, sam, true)).toEqual({ on: true });
    expect(setMarketingApproval(ctx, sam, false)).toEqual({ on: false });
    expect(marketingApprovalOn(ctx)).toBe(false);
  });

  it('holds an email until an admin says yes, and again after a change', async () => {
    const { ctx, sam, kim, ann, mail, sent, t } = setup();
    setMarketingApproval(ctx, sam, true);
    const send = () => sendEmail(ctx, mail, { contactId: ann.id, templateId: t.id });
    await expect(send()).rejects.toThrow("needs an admin's approval");
    const receipt = createTemplate(ctx, {
      name: 'Receipt',
      subject: 'Receipt',
      body: 'Thanks',
      kind: 'transactional',
    });
    await sendEmail(ctx, mail, { contactId: ann.id, templateId: receipt.id });
    expect(sent.map((e) => e.subject)).toEqual(['Receipt']);

    expect(requestContentApproval(ctx, kim, 'email', t.id)).toMatchObject({
      status: 'pending',
      requestedByName: 'Kim',
    });
    requestContentApproval(ctx, kim, 'email', t.id);
    expect(pendingContentApprovals(ctx)).toHaveLength(1);
    expect(listNotifications(ctx, sam.id).items.map((n) => n.text)).toEqual([
      'Kim asks you to approve the email “Spring”',
    ]);
    expect(listNotifications(ctx, kim.id).items).toEqual([]);
    const { updatedAt } = getContentApproval(ctx, 'email', t.id);
    const decide = (decision: 'approved' | 'rejected', extra = {}) =>
      decideContentApproval(ctx, sam, 'email', t.id, { decision, updatedAt, ...extra });
    expect(() => decideContentApproval(ctx, kim, 'email', t.id, { decision: 'approved' })).toThrow(
      'not allowed',
    );
    expect(() => decide('approved', { updatedAt: 'old' })).toThrow('changed since you opened it');
    expect(decide('rejected', { note: 'Too long' })).toMatchObject({
      status: 'rejected',
      note: 'Too long',
      decidedByName: 'Sam',
    });
    expect(listNotifications(ctx, kim.id).items[0]?.text).toBe(
      'The email “Spring” was rejected by Sam: Too long',
    );
    await expect(send()).rejects.toThrow('approval');
    decide('approved');
    expect(await send()).toMatchObject({ status: 'sent' });
    updateTemplate(ctx, t.id, { name: 'Spring sale' });
    expect(emailApprovalBlocker(ctx, t.id)).toBeNull();
    updateTemplate(ctx, t.id, { body: 'Hi again' });
    expect(getContentApproval(ctx, 'email', t.id).status).toBeNull();
    await expect(send()).rejects.toThrow('approval');
    expect(() => emailApprovalBlocker(ctx, 'nope')).toThrow('not found');
    expect(() => getContentApproval(ctx, 'page', 'nope')).toThrow('not found');
  });

  it('automations wait for the yes instead of sending', async () => {
    const { ctx, sam, ann, mail, sent, t } = setup();
    setMarketingApproval(ctx, sam, true);
    const registry = registerEmailActions(builtInActions(), mail);
    const wf = createWorkflow(ctx, registry, {
      name: 'Welcome',
      definition: {
        trigger: { type: 'manual' },
        entry: 'send',
        nodes: [
          {
            id: 'send',
            type: 'action',
            action: 'send_email',
            params: { templateId: t.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    enrollContact(ctx, wf.id, ann.id);
    await tick(ctx, registry);
    expect(sent).toEqual([]);
    decideContentApproval(ctx, sam, 'email', t.id, { decision: 'approved' });
    ctx.advance(61 * 60_000);
    await tick(ctx, registry);
    expect(sent).toHaveLength(1);
  });

  it('other subject lines need an admin too', async () => {
    const { ctx, sam, kim, ann, mail, sent, t } = setup();
    approveSubject(ctx, kim, t.id, 'Anything while it is off');
    setMarketingApproval(ctx, sam, true);
    decideContentApproval(ctx, sam, 'email', t.id, { decision: 'approved' });
    const input = { contactId: ann.id, templateId: t.id, subject: 'Tulips!' };
    await expect(sendEmail(ctx, mail, input)).rejects.toThrow('The subject line “Tulips!”');
    expect(() => {
      approveSubject(ctx, kim, t.id, 'Tulips!');
    }).toThrow('not allowed');
    approveSubject(ctx, sam, t.id, 'Tulips!');
    await sendEmail(ctx, mail, input);
    expect(sent[0]?.subject).toBe('Tulips!');
  });
});

describe('approve before publishing: pages', () => {
  function relay(ctx: ReturnType<typeof makeCtx>) {
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_1234567890abcdef',
      pullKey: `samr_${'k'.repeat(43)}`,
    });
    return async () => {
      let body = '';
      await publishLandingPages(ctx, ((_u: string, init: RequestInit) => {
        body = init.body as string;
        return Promise.resolve(new Response('{}'));
      }) as unknown as typeof fetch);
      return (JSON.parse(body) as { pages: { title: string; html: string; test?: unknown }[] })
        .pages;
    };
  }
  const blocks = (text: string) => [{ type: 'heading' as const, text }];

  it('keeps the approved version live while a change waits', async () => {
    const { ctx, sam } = setup();
    const live = relay(ctx);
    const old = createLandingPage(ctx, { title: 'Old', blocks: blocks('One') });
    setLandingPagePublished(ctx, old.id, true);
    setMarketingApproval(ctx, sam, true);
    expect(getContentApproval(ctx, 'page', old.id).status).toBe('approved');

    const page = createLandingPage(ctx, { title: 'New', blocks: blocks('New') });
    expect(() => setLandingPagePublished(ctx, page.id, true)).toThrow('before it is published');
    updateLandingPage(ctx, old.id, { slug: 'moved' });
    expect(getContentApproval(ctx, 'page', old.id).status).toBe('approved');
    updateLandingPage(ctx, old.id, { title: 'Old 2', blocks: blocks('Two') });
    expect(await live()).toMatchObject([{ slug: 'moved', title: 'Old', html: '<h1>One</h1>' }]);
    decideContentApproval(ctx, sam, 'page', old.id, { decision: 'approved' });
    expect(await live()).toMatchObject([{ title: 'Old 2', html: '<h1>Two</h1>' }]);
    ctx.db.prepare('UPDATE landing_pages SET approved_content = NULL').run();
    expect(await live()).toEqual([]);
  });

  it('a page test goes live once approved, and the kept version stays approved', async () => {
    const { ctx, sam } = setup();
    const live = relay(ctx);
    const page = createLandingPage(ctx, { title: 'A', blocks: blocks('A') });
    setMarketingApproval(ctx, sam, true);
    const ok = () =>
      decideContentApproval(ctx, sam, 'page', page.id, { decision: 'approved', note: '' });
    ok();
    setLandingPagePublished(ctx, page.id, true);
    startPageTest(ctx, page.id, { title: 'B', blocks: blocks('B') });
    expect((await live())[0]).not.toHaveProperty('test');
    endPageTest(ctx, page.id, 'a');
    expect(getContentApproval(ctx, 'page', page.id).status).toBeNull();
    const t = startPageTest(ctx, page.id, { title: 'B', blocks: blocks('B') });
    ok();
    expect((await live())[0]).toMatchObject({
      title: 'A',
      test: { id: t.id, title: 'B', html: '<h1>B</h1>' },
    });
    endPageTest(ctx, page.id, 'b');
    expect(getContentApproval(ctx, 'page', page.id).status).toBe('approved');
    const [now] = await live();
    expect(now).toMatchObject({ title: 'B', html: '<h1>B</h1>' });
    expect(now).not.toHaveProperty('test');
  });
});

import { describe, expect, it } from 'vitest';
import { registerEmailActions } from '../src/channels/actions.js';
import {
  composeEmail,
  sendEmail,
  sendTestEmail,
  type OutgoingEmail,
} from '../src/channels/email.js';
import { sampleContent } from '../src/channels/emailContent.js';
import {
  brokenPersonalLinks,
  fillPersonalLinks,
  linksWithoutFallback,
  safeAddress,
} from '../src/channels/personalLinks.js';
import { emailRecords } from '../src/channels/recordFields.js';
import {
  createSavedBlock,
  deleteSavedBlock,
  listSavedBlocks,
  updateSavedBlock,
} from '../src/channels/savedBlocks.js';
import { suggestedProducts } from '../src/channels/suggestProducts.js';
import { createTemplate, templateFields, updateTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { addDealContact } from '../src/crm/dealContacts.js';
import { createDeal, moveDeal } from '../src/crm/deals.js';
import { customFieldUses } from '../src/crm/fieldUses.js';
import { createHandPickedList } from '../src/crm/segments.js';
import {
  getContentApproval,
  requestContentApproval,
  setMarketingApproval,
} from '../src/marketing/contentApprovals.js';
import { createInvoice, issueInvoice } from '../src/revenue/invoices.js';
import { createProduct, updateProduct } from '../src/revenue/products.js';
import { recordStockMovement, saveStockSettings } from '../src/revenue/stock.js';
import { createTicket, updateTicket } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { createFirstOwner } from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import { drain } from '../src/workflows/engine.js';
import { saveSharedValue, sharedValueUses } from '../src/workflows/sharedValues.js';
import { createWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const sent: OutgoingEmail[] = [];
  const transport = {
    send: (e: OutgoingEmail) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: e.messageId });
    },
  };
  const ann = createContact(ctx, { email: 'ann@x.example', firstName: 'Ann' });
  let n = 0;
  const email = (body: string, subject = 'S') =>
    createTemplate(ctx, { name: `T${String((n += 1))}`, subject, body, kind: 'transactional' });
  const text = (body: string, contactId = ann.id) =>
    composeEmail(ctx, email(body).id, contactId, 'm').text;
  return { ctx, sent, transport, ann, email, text };
}

describe('personal links', () => {
  const fill = (t: string, custom: Record<string, string> = {}, sample?: string) =>
    fillPersonalLinks(t, custom, sample);
  it('uses each person’s own address, or the other one, or leaves the button out', () => {
    const t = 'Hi\n\n% align=center\n>> [Open]({{custom.page}})\n\nBye';
    expect(fill(t, { 'custom.page': 'https://a.example/1' })).toContain(
      '>> [Open](https://a.example/1)',
    );
    expect(
      fill(t)
        .split(/\n\s*\n/)
        .filter((b) => b.trim() !== ''),
    ).toEqual(['Hi', 'Bye']);
    expect(fill('>> [Open]({{custom.page | https://b.example/}})')).toBe(
      '>> [Open](https://b.example/)',
    );
    expect(fill('See [your page]({{custom.page}}) now')).toBe('See your page now');
    expect(fill(':: social\n[A](https://a.example)\n[B]({{custom.b}})')).toBe(
      ':: social\n[A](https://a.example)',
    );
    expect(fill('Same [x](https://a.example)')).toBe('Same [x](https://a.example)');
    expect(fill('>> [Open]({{custom.page}})', {}, 'https://s.example')).toContain('s.example');
  });

  it('never links to an unsafe address from someone’s record', () => {
    for (const bad of [
      'javascript:alert(1)',
      'http://a.example',
      'https://me:pw@a.example',
      'https://localhost/x',
      'not an address',
      `https://a.example/${'x'.repeat(2100)}`,
      'data:text/html,hi',
    ])
      expect(safeAddress(bad), bad).toBeNull();
    expect(safeAddress('https://a.example/x)(>> [y](z){{email}}')).not.toMatch(/[(){} ]/);
    expect(fill('[x](https://a.example/?q={{custom.q}})', { 'custom.q': 'a b&c=d/..' })).toBe(
      '[x](https://a.example/?q=a%20b%26c%3Dd%2F..)',
    );
    expect(fill('[x](https://a.example/?q={{custom.q | hi}})')).toBe(
      '[x](https://a.example/?q=hi)',
    );
    // A detail can't become part of the site's name.
    expect(fill('see [x](https://a{{custom.q}}/b)', { 'custom.q': '.evil.example' })).toBe('see x');
    expect(brokenPersonalLinks('[x](https://a{{custom.q}}/b) [y]({{custom.p}})')).toEqual(['x']);
    expect(
      brokenPersonalLinks('[y](https://a.example/?a={{custom.p}}) [z](https://a.example)'),
    ).toEqual([]);
    expect(linksWithoutFallback('[y]({{custom.p}}) [z]({{custom.p | https://a.example}})')).toEqual(
      ['y'],
    );
  });

  it('still takes addresses the team shares, http and as the start of one', () => {
    const v = { 'shared.site': 'http://bloom.example' };
    expect(fill('[a]({{shared.site}})', v)).toBe('[a](http://bloom.example/)');
    expect(fill('[a]({{shared.site}}/offers?n={{firstName}})', { ...v, firstName: 'Ann' })).toBe(
      '[a](http://bloom.example/offers?n=Ann)',
    );
  });

  it('works in a real email', () => {
    const { ctx, ann, text } = setup();
    defineCustomField(ctx, { objectType: 'contact', key: 'page', label: 'Page', type: 'text' });
    expect(text('Hi\n\n>> [Open]({{custom.page}})')).toBe('Hi');
    ctx.db
      .prepare(`UPDATE contacts SET custom = '{"page":"https://bloom.example/ann"}' WHERE id = ?`)
      .run(ann.id);
    expect(text('Hi\n\n>> [Open]({{custom.page}})')).toContain('Open (https://bloom.example/ann)');
  });
});

describe('saved blocks', () => {
  it('reach every email not sent yet, never one that is', async () => {
    const { ctx, sent, transport, ann, email } = setup();
    const b = createSavedBlock(ctx, { name: 'Offer', body: 'Ten percent off\n\n---\n\nUntil May' });
    const t = email(`Hi {{firstName}}\n\n:: saved ${b.id}`);
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: t.id });
    const changed = updateSavedBlock(ctx, b.id, { name: 'Offer', body: 'Half price' });
    expect(changed.usedBy).toEqual([{ id: t.id, name: t.name }]);
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: t.id });
    expect(sent.map((e) => e.text)).toEqual([
      'Hi Ann\n\nTen percent off\n\nUntil May',
      'Hi Ann\n\nHalf price',
    ]);
    await sendTestEmail(ctx, transport, { subject: 'x', body: t.body, to: 'me@x.example' });
    expect(sent[2]?.text).toContain('Half price');
  });

  it('can be for one list only, and leave nothing when gone', () => {
    const { ctx, ann, text } = setup();
    const b = createSavedBlock(ctx, { name: 'VIP', body: 'Hello VIP\n\nThanks' });
    const list = createHandPickedList(ctx, { name: 'VIPs' });
    expect(text(`Hi\n\n%? on=${list.id}\n:: saved ${b.id}`)).toBe('Hi');
    expect(text(`Hi\n\n%? not=${list.id}\n:: saved ${b.id}`)).toBe('Hi\n\nHello VIP\n\nThanks');
    expect(sampleContent(ctx, 'Hi\n\n:: saved nothere')).toBe('Hi');
    expect(ann.id).not.toBe('');
  });

  it('are checked like an email, named once and kept while in use', () => {
    const { ctx, email } = setup();
    const b = createSavedBlock(ctx, {
      name: 'Footer',
      body: 'Call {{phone | us}}',
    });
    expect(() => createSavedBlock(ctx, { name: 'footer', body: 'x' })).toThrow(/already/);
    for (const body of [`:: saved ${b.id}`, '%% bg=#ffffff', '%? on=abc\nHi', 'Hi {{nope}}'])
      expect(() => createSavedBlock(ctx, { name: 'Bad', body }), body).toThrow();
    expect(() => email(':: saved missing1')).toThrow(/gone/);
    const t = email(`:: saved ${b.id}`);
    expect(() => {
      deleteSavedBlock(ctx, b.id);
    }).toThrow(`Used in "${t.name}"`);
    for (let i = 0; i < 4; i += 1) email(`:: saved ${b.id}`);
    expect(() => {
      deleteSavedBlock(ctx, b.id);
    }).toThrow(/and 2 more/);
    ctx.db.prepare('DELETE FROM email_templates').run();
    deleteSavedBlock(ctx, b.id);
    expect(listSavedBlocks(ctx)).toEqual([]);
    expect(() => {
      deleteSavedBlock(ctx, b.id);
    }).toThrow(/not found/);
  });

  it('take away an approval when they change, and count as using a field', () => {
    const { ctx, email } = setup();
    const sam = createFirstOwner(ctx, {
      email: 'sam@x.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    setMarketingApproval(ctx, sam, true);
    const f = defineCustomField(ctx, {
      objectType: 'contact',
      key: 'pet',
      label: 'Pet',
      type: 'text',
    });
    saveSharedValue(ctx, { name: 'phone', value: '020 7946 0000' });
    const b = createSavedBlock(ctx, { name: 'Pet', body: '{{custom.pet | pet}} {{shared.phone}}' });
    const t = email(`:: saved ${b.id}`);
    updateTemplate(ctx, t.id, { kind: 'marketing' });
    requestContentApproval(ctx, sam, 'email', t.id);
    const before = getContentApproval(ctx, 'email', t.id);
    expect(before.status).toBe('pending');
    ctx.advance(1000);
    updateSavedBlock(ctx, b.id, { name: 'Pets', body: '{{custom.pet | pet}} {{shared.phone}}' });
    expect(getContentApproval(ctx, 'email', t.id).status).toBe('pending');
    updateSavedBlock(ctx, b.id, {
      name: 'Pets',
      body: 'New {{custom.pet | pet}} {{shared.phone}}',
    });
    const after = getContentApproval(ctx, 'email', t.id);
    expect(after.status).toBeNull();
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(customFieldUses(ctx, f.id).uses).toEqual([{ kind: 'Saved email block', name: 'Pets' }]);
    expect(sharedValueUses(ctx, 'phone')).toEqual(['the saved email block “Pets”']);
  });
});

describe('details of deals and tickets', () => {
  it('uses the newest open deal, or the one chosen, and records which', async () => {
    const { ctx, sent, transport, ann, email } = setup();
    const f = defineCustomField(ctx, {
      objectType: 'deal',
      key: 'venue',
      label: 'Venue',
      type: 'text',
    });
    const old = createDeal(ctx, {
      name: 'Old',
      contactId: ann.id,
      amount: 1200,
      closeDate: '2026-12-31',
      custom: { venue: 'Hall' },
    });
    ctx.advance(1000);
    const bo = createContact(ctx, { email: 'bo@x.example' });
    const shared = createDeal(ctx, { name: 'Shared', contactId: bo.id });
    addDealContact(ctx, shared.id, ann.id, 'user');
    expect(templateFields(ctx)).toEqual(
      expect.arrayContaining(['deal.name', 'deal.custom.venue', 'ticket.number']),
    );
    const t = email(
      '{{deal.name}} {{deal.amount | tbc}} {{deal.stage}} {{deal.closeDate}} {{deal.custom.venue}}',
      'About {{deal.name}}',
    );
    const m = await sendEmail(ctx, transport, { contactId: ann.id, templateId: t.id });
    expect(m).toMatchObject({ status: 'sent', dealId: shared.id, ticketId: null });
    expect(sent[0]).toMatchObject({ subject: 'About Shared' });
    expect(sent[0]?.text).toContain('Shared tbc');
    const chosen = await sendEmail(ctx, transport, {
      contactId: ann.id,
      templateId: t.id,
      about: { dealId: old.id },
    });
    expect(chosen.dealId).toBe(old.id);
    expect(sent[1]?.text).toMatch(/^Old .*1,200\.00 \S+ 31 Dec 2026 Hall$/);
    expect(emailRecords(ctx, ann.id).deals.map((d) => d.id)).toEqual([shared.id, old.id]);
    await expect(
      sendEmail(ctx, transport, {
        contactId: bo.id,
        templateId: t.id,
        about: { dealId: old.id },
      }),
    ).rejects.toThrow('That deal isn’t this person’s');
    expect(customFieldUses(ctx, f.id).uses).toEqual([{ kind: 'Email', name: t.name }]);
  });

  it('says why nothing was sent to someone without one, unless every detail has a fallback', async () => {
    const { ctx, sent, transport, ann, email } = setup();
    const need = email('About {{ticket.subject}}');
    expect(
      await sendEmail(ctx, transport, { contactId: ann.id, templateId: need.id }),
    ).toMatchObject({
      status: 'suppressed',
      statusReason: 'it uses details of a ticket, and this person has no open ticket',
    });
    const deal = email('About {{deal.name}}');
    expect(
      (await sendEmail(ctx, transport, { contactId: ann.id, templateId: deal.id })).statusReason,
    ).toContain('no open deal');
    const fine = email('About {{ticket.subject | your question}}');
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: fine.id });
    expect(sent.map((e) => e.text)).toEqual(['About your question']);
    const t = createTicket(ctx, { subject: 'Wilted', contactId: ann.id, channel: 'manual' });
    await sendEmail(ctx, transport, { contactId: ann.id, templateId: need.id });
    expect(sent[1]?.text).toBe('About Wilted');
    updateTicket(ctx, t.id, { status: 'closed' });
    expect(emailRecords(ctx, ann.id).tickets).toHaveLength(1);
    expect(
      (await sendEmail(ctx, transport, { contactId: ann.id, templateId: need.id })).status,
    ).toBe('suppressed');
  });

  it('uses the deal that started an automation, not a newer one', async () => {
    const { ctx, sent, transport, ann, email } = setup();
    const registry = registerEmailActions(builtInActions(), transport);
    const t = email('{{deal.name}}');
    const wf = createWorkflow(ctx, registry, {
      name: 'Won',
      definition: {
        trigger: { type: 'event', eventType: 'deal.stage_changed' },
        entry: 's',
        nodes: [
          {
            id: 's',
            type: 'action',
            action: 'send_email',
            params: { templateId: t.id },
            next: null,
          },
        ],
      },
    });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const first = createDeal(ctx, { name: 'First', contactId: ann.id });
    ctx.advance(1000);
    createDeal(ctx, { name: 'Second', contactId: ann.id });
    const next = ctx.db
      .prepare(
        'SELECT id FROM pipeline_stages WHERE pipeline_id = ? AND id <> ? ORDER BY position LIMIT 1',
      )
      .pluck()
      .get(first.pipelineId, first.stageId) as string;
    moveDeal(ctx, first.id, next);
    await drain(ctx, registry);
    expect(sent.map((e) => e.text)).toEqual(['First']);
  });
});

describe('product suggestions', () => {
  function shop() {
    const s = setup();
    const p = (name: string, more: Record<string, unknown> = {}) =>
      createProduct(s.ctx, { name, unitPrice: 10, ...more });
    const buy = (contactId: string, ...productIds: string[]) => {
      const inv = createInvoice(s.ctx, {
        contactId,
        lines: productIds.map((productId) => ({ productId, quantity: 1 })),
      });
      issueInvoice(s.ctx, inv.id);
    };
    const others = ['a', 'b', 'c', 'd'].map(
      (n) => createContact(s.ctx, { email: `${n}@x.example` }).id,
    );
    return { ...s, p, buy, others };
  }

  it('starts with what people who bought the same also bought, then the most popular', () => {
    const { ctx, ann, p, buy, others } = shop();
    const [vase, tulips, seeds, rare, gone, out, cards] = [
      p('Vase'),
      p('Tulips', { description: '# Fresh **every** [day](x)' }),
      p('Seeds'),
      p('Rare'),
      p('Gone'),
      p('Out'),
      p('Cards'),
    ];
    const [a = '', b = '', c = '', d = ''] = others;
    buy(ann.id, vase.id);
    buy(a, vase.id, tulips.id, gone.id, out.id, rare.id);
    buy(b, vase.id, tulips.id, gone.id, out.id);
    buy(c, seeds.id, cards.id);
    buy(d, seeds.id, cards.id, seeds.id);
    updateProduct(ctx, gone.id, { active: false });
    saveStockSettings(ctx, out.id, { tracked: true });
    expect(suggestedProducts(ctx, ann.id, 6).map((x) => [x.name, x.why, x.customers])).toEqual([
      ['Tulips', 'bought_together', 2],
      ['Cards', 'popular', 2],
      ['Seeds', 'popular', 2],
    ]);
    recordStockMovement(ctx, { productId: out.id, quantity: 5, reason: 'counted' });
    expect(suggestedProducts(ctx, ann.id, 6)).toHaveLength(4);
    expect(suggestedProducts(ctx, ann.id, 1)).toHaveLength(1);
  });

  it('puts them in the email as product boxes, or leaves the part out', () => {
    const { ctx, ann, p, buy, others, text, email } = shop();
    const body = 'Hi\n\n:: suggested 2 [See it](https://bloom.example/shop)';
    expect(text(body)).toBe('Hi');
    const tulips = p('Tu**lips', { description: '# Fresh [day](x)' });
    for (const o of others) buy(o, tulips.id);
    const html = composeEmail(ctx, email(body).id, ann.id, 'm').html;
    expect(html).toContain('<h3>Tu*lips</h3>');
    expect(html).toContain('Fresh [day] (x)');
    expect(html).toContain('<strong>');
    expect(html).toContain('href="https://bloom.example/shop"');
    expect(text(':: suggested 1')).toMatch(/^Tu\*lips/);
    expect(sampleContent(ctx, '% align=center\n:: suggested 1')).toContain(
      '% align=center\n:: product',
    );
  });

  it('sends nothing when there is nothing in it for this person', async () => {
    const { ctx, transport, ann, email } = shop();
    const t = email(':: suggested 3\n\n%% bg=#ffffff');
    expect(
      (await sendEmail(ctx, transport, { contactId: ann.id, templateId: t.id })).statusReason,
    ).toBe('there is nothing in it for this person');
  });
});
